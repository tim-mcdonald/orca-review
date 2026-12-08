// The plugin's worker: reviews a workspace's diff with a read-only agent, keeps the result in a
// file the review tab shows, sends findings to an agent to fix, and re-checks when it is done.
// The review file is the only state, so a worker restart loses nothing but a review in flight.
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { parseDiff } from './diff'
import { askReviewer, baseFile, collectDiff, commonGitDir, exec, headOf, hideReviewDir } from './git'
import { addComment, applyReply, askPrompt, counts, fixPrompt, fixTargets, mergeThreads, phaseOf, postable, prNoun, prRef, rememberDismissed, reviewDraft, reviewPrompt, type DismissedPattern } from './guide'
import { loadPr, openAt, postReview } from './pr'
import { REVIEW_DIR, REVIEW_FILE, SCHEMA, type PanelState, type Review, type VerificationRun } from './protocol'

type Workspace = { id: string; name: string; path: string }

/** Reviews in flight, by workspace id. */
const running = new Map<string, Promise<void>>()
/** Workspaces where a review or a fix is starting: taken before the first await, so two presses
 *  (a double click, or the panel and the tab) never start two reviewers or two fixing agents. */
const starting = new Set<string>()
/** For tests: resolves once no review is starting or in flight. */
export async function settled(): Promise<void> {
  while (running.size > 0 || starting.size > 0) {
    await Promise.all(running.values())
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** How long a fixing agent must stay done before its fix is re-checked; tests shorten it. */
export const timing = { settleMs: 15_000, reviewDelayMs: 30_000 }
/** The pending re-check of each workspace whose fixing agent just went done. */
const settling = new Map<string, ReturnType<typeof setTimeout>>()
/** Debounced automatic reviews after explicit saves in Orca's editor. */
const saved = new Map<string, ReturnType<typeof setTimeout>>()
/** Save checks serialized by workspace: a slow diff read must not race the review it starts. */
const saveChecks = new Map<string, Promise<void>>()
/** Workspaces whose diff changed while a review or fix was too busy to restart it. */
const stale = new Set<string>()
/** The exact diff each running review is reading, so a save already inside it is not stale. */
const inFlightDiff = new Map<string, string>()

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

async function readSettings(orca: OrcaWorkerApi) {
  const all = await orca.settings.get()
  const text = (key: string): string => (typeof all[key] === 'string' ? all[key].trim() : '')
  return {
    agent: text('agent') || 'claude',
    model: text('model'),
    // Empty means the reviewer's model: one model set in Settings covers both.
    fixModel: text('fixModel') || text('model'),
    baseBranch: text('baseBranch'),
    extraInstructions: text('extraInstructions'),
    fixRounds: typeof all.fixRounds === 'number' ? all.fixRounds : 1,
    verifyCommand: text('verifyCommand'),
    reviewOnSave: all.reviewOnSave !== false
  }
}

/** The workspace an id names (the focused one without an id), checked against Orca's own list. */
async function workspaceOf(orca: OrcaWorkerApi, id?: string): Promise<Workspace> {
  const wanted = id ?? (await orca.host.call('workspace.readContext'))?.workspaceId
  if (!wanted) throw new Error('Focus a workspace first')
  const { workspaces } = await orca.host.call('workspace.list')
  const ws = workspaces.find((w) => w.id === wanted)
  if (!ws) throw new Error('That workspace is not open in Orca')
  // The worker runs git and the reviewer on this computer.
  if (ws.hostId && ws.hostId !== 'local')
    throw new Error('Review Loop reviews workspaces on this computer only')
  return { id: ws.id, name: ws.name, path: ws.path }
}

async function load(ws: Workspace): Promise<Review | null> {
  try {
    const review = JSON.parse(await readFile(join(ws.path, REVIEW_FILE), 'utf8')) as Review
    const whole =
      review?.schema === SCHEMA &&
      review.workspaceId === ws.id &&
      [review.files, review.hunks, review.groups, review.findings].every(Array.isArray)
    return whole ? review : null
  } catch {
    return null
  }
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')

/** Stable across worktrees of one repository on this computer; never derivable back to its path. */
async function repoHash(ws: Workspace): Promise<string> {
  const common = await commonGitDir(ws.path).catch(() => '')
  const id = common ? resolve(ws.path, common) : resolve(ws.path)
  return sha(id).slice(0, 24)
}

const memoryKey = async (ws: Workspace): Promise<string> => `dismissed:${await repoHash(ws)}`
const verifyKey = async (ws: Workspace): Promise<string> => `verify:${await repoHash(ws)}`

function memoryValue(raw: unknown): DismissedPattern[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((m): m is Record<string, unknown> => typeof m === 'object' && m !== null)
    .map((m) => ({
      file: typeof m.file === 'string' ? m.file.slice(0, 500) : '',
      title: typeof m.title === 'string' ? m.title.slice(0, 200) : '',
      detail: typeof m.detail === 'string' ? m.detail.slice(0, 1000) : '',
      dismissedAt: typeof m.dismissedAt === 'number' ? m.dismissedAt : 0
    }))
    .filter((m) => m.file && m.title)
    .slice(0, 50)
}

async function loadMemory(orca: OrcaWorkerApi, ws: Workspace): Promise<DismissedPattern[]> {
  const key = await memoryKey(ws)
  const answer = await orca.host.call('storage.get', { key }).catch(() => null)
  return memoryValue(answer?.value)
}

async function saveMemory(orca: OrcaWorkerApi, ws: Workspace, memory: readonly DismissedPattern[]): Promise<void> {
  await orca.host.call('storage.set', { key: await memoryKey(ws), value: [...memory] })
}

async function loadVerifyCommand(orca: OrcaWorkerApi, ws: Workspace): Promise<string> {
  const answer = await orca.host.call('storage.get', { key: await verifyKey(ws) }).catch(() => null)
  return typeof answer?.value === 'string' ? answer.value.trim() : ''
}

async function save(orca: OrcaWorkerApi, ws: Workspace, review: Review): Promise<void> {
  // A link at any of these would have the worker write outside the workspace.
  for (const part of ['.orca', REVIEW_DIR, REVIEW_FILE]) {
    const stat = await lstat(join(ws.path, part)).catch(() => null)
    if (stat?.isSymbolicLink()) throw new Error(`${part} in this workspace is a link: remove it first`)
  }
  await mkdir(join(ws.path, REVIEW_DIR), { recursive: true })
  await writeFile(join(ws.path, REVIEW_FILE), `${JSON.stringify(review)}\n`)
  orca.panels.post('review.changed', { workspaceId: ws.id })
  void showStatus(orca)
}

const openTab = (orca: OrcaWorkerApi, ws: Workspace) =>
  orca.host.call('editor.open', { workspaceId: ws.id, path: REVIEW_FILE })

/** Runs the person's configured proof command and writes its result only if this is still its review round. */
async function runVerification(orca: OrcaWorkerApi, ws: Workspace, run: VerificationRun): Promise<void> {
  const started = Date.now()
  const shell = process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : '/bin/sh'
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', run.command] : ['-lc', run.command]
  let next: VerificationRun
  try {
    const r = await exec.run(shell, args, { cwd: ws.path, timeoutMs: 10 * 60_000 })
    const output = [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join('\n').slice(-6000)
    next = {
      ...run,
      status: r.code === 0 ? 'passed' : 'failed',
      finishedAt: Date.now(),
      durationMs: Date.now() - started,
      exitCode: r.code,
      ...(output ? { output } : {})
    }
  } catch (e) {
    next = { ...run, status: 'error', finishedAt: Date.now(), durationMs: Date.now() - started, error: message(e) }
  }
  const now = await load(ws)
  // A newer review or replacement run owns the file now.
  if (now?.round !== run.round || now.verification?.startedAt !== run.startedAt || now.verification.command !== run.command) return
  await save(orca, ws, { ...now, verification: next })
}

async function showStatus(orca: OrcaWorkerApi): Promise<void> {
  const ws = await workspaceOf(orca).catch(() => null)
  const review = ws && (await load(ws))
  const c = counts(review?.findings ?? [])
  const bar = !review
    ? ({ text: 'Review', tone: 'neutral' } as const)
    : review.state === 'reviewing'
      ? ({ text: 'Reviewing', tone: 'accent' } as const)
      : review.state === 'error'
        ? ({ text: 'Review failed', tone: 'danger' } as const)
        : c.fixing > 0
          ? ({ text: `Fixing ${c.fixing}`, tone: 'accent' } as const)
          : c.bug > 0
            ? ({ text: plural(c.bug, 'bug'), tone: 'danger' } as const)
            : review.verification?.status === 'failed' || review.verification?.status === 'error'
              ? ({ text: 'Verification failed', tone: 'danger' } as const)
              : c.warning > 0
                ? ({ text: plural(c.warning, 'warning'), tone: 'warning' } as const)
                : review.verification?.status === 'running'
                  ? ({ text: 'Verifying', tone: 'accent' } as const)
                  : ({ text: 'Review clear', tone: 'success' } as const)
  await orca.host
    .call('statusBar.update', { id: 'review', ...bar })
    .catch((e: unknown) => orca.log(`status bar: ${message(e)}`))
}

/**
 * Starts a review and returns once the diff is on disk; the reviewer's answer lands later.
 * `fixRound` is above 0 when this is the re-check after an agent's fix.
 */
async function run(orca: OrcaWorkerApi, ws: Workspace, fixRound = 0): Promise<void> {
  if (running.has(ws.id) || starting.has(ws.id)) return
  starting.add(ws.id)
  try {
    // A fresh review would drop the fix state and read half-edited code: the re-check runs when the agent is done.
    if (fixRound === 0 && (await load(ws))?.fix) throw new Error('An agent is fixing findings here: review again when it is done')
    await start(orca, ws, fixRound)
  } catch (e) {
    inFlightDiff.delete(ws.id)
    // A re-check that never started cleared nothing: give the fix's findings back, or they stay
    // "fixing" and every later fix is refused.
    const now = fixRound > 0 ? await load(ws) : null
    if (now?.fix)
      await save(orca, ws, {
        ...now,
        state: 'error',
        error: message(e),
        fix: undefined,
        findings: now.findings.map((f) => (f.status === 'fixing' ? { ...f, status: 'open' as const } : f))
      })
    throw e
  } finally {
    starting.delete(ws.id)
  }
}

async function start(orca: OrcaWorkerApi, ws: Workspace, fixRound: number): Promise<void> {
  // A full review reads the whole current diff; a narrowed fix re-check does not clear staleness.
  if (fixRound === 0) stale.delete(ws.id)
  const settings = await readSettings(orca)
  const previous = await load(ws)
  const storedVerifyCommand = await loadVerifyCommand(orca, ws)
  const verifyCommand = settings.verifyCommand || storedVerifyCommand
  const verifySource = settings.verifyCommand ? ('setting' as const) : ('repository' as const)
  const found = await loadPr(ws.path, true)
  // A pull request is reviewed against the branch it merges into, which is not always the default one.
  const diff = await collectDiff(ws.path, settings.baseBranch, found ? `origin/${found.pr.base}` : undefined)
  const diffId = `${sha(diff.patch)}:${diff.headSha}:${diff.baseSha}`
  inFlightDiff.set(ws.id, diffId)
  const { files, hunks } = parseDiff(diff.patch)
  if (files.length === 0) throw new Error(`No changes against ${diff.base}`)
  // Findings carry over on the same branch, so the reviewer says which ones the code now fixes.
  const carried = previous?.branch === diff.branch ? previous : null
  const round = (carried?.round ?? 0) + 1
  const fresh: Review = {
    schema: SCHEMA,
    workspaceId: ws.id,
    branch: diff.branch,
    base: diff.base,
    baseSha: diff.baseSha,
    headSha: diff.headSha,
    dirty: diff.dirty,
    patchSha: sha(diff.patch),
    headNow: diff.headSha,
    // A failed read (offline, signed out) keeps the pull request already known.
    ...(found ? { pr: found.pr } : carried?.pr ? { pr: carried.pr } : {}),
    state: 'reviewing',
    startedAt: Date.now(),
    round,
    summary: '',
    files,
    hunks,
    groups: [],
    findings: carried?.findings ?? [],
    ...(verifyCommand
      ? { verification: { round, command: verifyCommand, status: 'running' as const, startedAt: Date.now(), source: verifySource } }
      : {}),
    nextFinding: carried?.nextFinding ?? 1
  }
  // Only threads that were read: a failed read must not pass for "all resolved".
  const started = found?.threads ? mergeThreads(fresh, found.threads) : fresh
  await hideReviewDir(ws.path).catch((e: unknown) => orca.log(`git exclude: ${message(e)}`))
  await save(orca, ws, started)
  if (started.verification)
    void runVerification(orca, ws, started.verification).catch((e: unknown) => orca.log(`verification in ${ws.name}: ${message(e)}`))
  // Repository instructions are read from the base branch: the change under review cannot rewrite its own review rules.
  const [memory, repoInstructions] = await Promise.all([
    loadMemory(orca, ws),
    baseFile(ws.path, diff.base, '.reviewloop.md')
  ])
  const instructions = [settings.extraInstructions, repoInstructions].filter(Boolean).join('\n\n')

  const job = async (): Promise<void> => {
    let done: Review
    try {
      const reply = await askReviewer(
        ws.path,
        // Narrowed only for the re-check after a fix, and only if the last review finished:
        // "Review again" and a retry after a failure read the whole change.
        reviewPrompt(
          started,
          instructions,
          fixRound > 0 && carried?.state === 'ready' ? carried.hunks : undefined,
          memory
        ),
        settings.model
      )
      // Read again: a finding may have been dismissed while the reviewer worked.
      done = { ...applyReply((await load(ws)) ?? started, reply), state: 'ready' }
    } catch (e) {
      const now = (await load(ws)) ?? started
      // The diff still shows. Findings an agent was fixing go back to open for the next review.
      const findings = now.findings.map((f) => (f.status === 'fixing' ? { ...f, status: 'open' as const } : f))
      done = { ...now, state: 'error', error: message(e), findings }
    }
    done.finishedAt = Date.now()
    await save(orca, ws, done)
    const c = counts(done.findings)
    const body =
      done.state === 'error'
        ? `Failed: ${done.error}`
        : c.bug + c.warning > 0
          ? `${plural(c.bug, 'bug')}, ${plural(c.warning, 'warning')}`
          : 'No bugs or warnings'
    void orca.host
      .call('notifications.show', { title: `Review of ${ws.name}`, body })
      .catch(() => undefined)
    // The loop: after a fix the person started, keep fixing while findings stay open, up to the cap.
    if (done.state === 'ready' && fixRound > 0 && fixRound < settings.fixRounds && fixTargets(done).length > 0)
      await fix(orca, ws, undefined, fixRound + 1)
  }
  running.set(
    ws.id,
    job()
      .catch((e: unknown) => orca.log(`review of ${ws.name}: ${message(e)}`))
      .finally(() => {
        running.delete(ws.id)
        inFlightDiff.delete(ws.id)
        // A save during the review made its result stale before it landed: replace it now.
        if (stale.delete(ws.id)) void run(orca, ws).catch((e: unknown) => orca.log(`stale review of ${ws.name}: ${message(e)}`))
      })
  )
}

async function fix(
  orca: OrcaWorkerApi,
  ws: Workspace,
  ids: readonly string[] | undefined,
  round: number
): Promise<{ terminalId: string }> {
  if (starting.has(ws.id)) throw new Error('A review or a fix is already starting here')
  starting.add(ws.id)
  try {
    return await launchFix(orca, ws, ids, round)
  } finally {
    starting.delete(ws.id)
  }
}

/** The model for the agent launch in flight, read by the launch hook; empty when there is none. */
let launchModel = ''

/**
 * Starts the agent from Settings in a workspace. Orca's launch takes no model, so for Claude Code
 * the launch hook hands it the fixing model from Settings; with no model set it runs on Claude's own default.
 * shortcut: other agents launch on their own default model, add their model env or flag when wanted.
 */
let launchQueue: Promise<unknown> = Promise.resolve()

function launchAgent(orca: OrcaWorkerApi, ws: Workspace, prompt: string): Promise<{ terminalId: string }> {
  // One launch at a time: launchModel is shared, so overlapping launches would clear each other's.
  const launch = async (): Promise<{ terminalId: string }> => {
    const { agent, fixModel } = await readSettings(orca)
    // An environment value: nothing but the characters a model name has.
    launchModel = agent === 'claude' && /^[\w.:[\]-]+$/.test(fixModel) ? fixModel : ''
    try {
      return await orca.host.call('agent.launch', { workspaceId: ws.id, agent, prompt })
    } finally {
      launchModel = ''
    }
  }
  const result = launchQueue.then(launch, launch)
  launchQueue = result.catch(() => undefined)
  return result
}

async function launchFix(
  orca: OrcaWorkerApi,
  ws: Workspace,
  ids: readonly string[] | undefined,
  round: number
): Promise<{ terminalId: string }> {
  const review = await load(ws)
  if (!review || review.state !== 'ready') throw new Error('Review this workspace first')
  if (review.fix) throw new Error('An agent is already fixing findings here: review again when it is done')
  const targets = fixTargets(review, ids)
  if (targets.length === 0) throw new Error('No open findings to fix')
  const { terminalId } = await launchAgent(orca, ws, fixPrompt(review, targets))
  const fixing = new Set(targets.map((f) => f.id))
  await save(orca, ws, {
    ...review,
    findings: review.findings.map((f) => (fixing.has(f.id) ? { ...f, status: 'fixing' } : f)),
    fix: { terminalId, ids: [...fixing], round, working: false, startedAt: Date.now() }
  })
  // The agent may have reported 'working' before the save above, when the status handler ignored it: catch up.
  const { agents } = await orca.host.call('agents.list', { workspaceId: ws.id })
  if (agents.find((a) => a.terminalId === terminalId)?.state === 'working') {
    const now = await load(ws)
    if (now?.fix?.terminalId === terminalId && !now.fix.working)
      await save(orca, ws, { ...now, fix: { ...now.fix, working: true } })
  }
  return { terminalId }
}

/**
 * Reads the pull request and HEAD again and writes what changed into the review file: its state
 * and checks, new commits, and unresolved threads as findings.
 */
async function syncPr(orca: OrcaWorkerApi, ws: Workspace): Promise<Review | null> {
  const [found, headNow] = await Promise.all([loadPr(ws.path), headOf(ws.path).catch(() => undefined)])
  // Read after the slow calls: only these fields are replaced, whatever else was saved meanwhile.
  const review = await load(ws)
  if (!review) return null
  // A failed read (offline, signed out) keeps the pull request and the threads already known.
  const seen = found ? { ...review, pr: found.pr } : review
  // A running review saves from its own copy: threads merged now could be overwritten and their ids reused.
  const next = found?.threads && review.state !== 'reviewing' ? mergeThreads(seen, found.threads) : seen
  const now = { ...next, ...(headNow ? { headNow } : {}) }
  if (JSON.stringify(now) !== JSON.stringify(review)) await save(orca, ws, now)
  return now
}

async function reviewOf(orca: OrcaWorkerApi, workspaceId: string): Promise<{ ws: Workspace; review: Review }> {
  const ws = await workspaceOf(orca, workspaceId)
  const review = await load(ws)
  if (!review) throw new Error('This workspace has no review')
  return { ws, review }
}

/** Reviews a save only when it changed the reviewed diff or moved HEAD; never for a workspace with no review. */
async function reviewAfterSave(orca: OrcaWorkerApi, workspaceId: string): Promise<void> {
  const settings = await readSettings(orca)
  if (!settings.reviewOnSave) return
  const ws = await workspaceOf(orca, workspaceId)
  const current = await load(ws)
  if (!current) return
  const diff = await collectDiff(ws.path, current.base)
  if (parseDiff(diff.patch).files.length === 0) return
  const diffId = `${sha(diff.patch)}:${diff.headSha}:${diff.baseSha}`
  const moved = diff.headSha !== current.headSha || diff.baseSha !== current.baseSha
  const changed = sha(diff.patch) !== current.patchSha
  if (!moved && !changed && current.patchSha) return
  if (current.state !== 'ready' || current.fix || running.has(ws.id) || starting.has(ws.id)) {
    if (inFlightDiff.get(ws.id) !== diffId) stale.add(ws.id)
    return
  }
  await run(orca, ws)
}

function scheduleSavedReview(orca: OrcaWorkerApi, workspaceId: string): void {
  clearTimeout(saved.get(workspaceId))
  saved.set(
    workspaceId,
    setTimeout(() => {
      saved.delete(workspaceId)
      const prior = saveChecks.get(workspaceId) ?? Promise.resolve()
      const check = prior
        .then(() => reviewAfterSave(orca, workspaceId))
        .catch((e: unknown) => orca.log(`review after save: ${message(e)}`))
      saveChecks.set(workspaceId, check)
      void check.finally(() => {
        if (saveChecks.get(workspaceId) === check) saveChecks.delete(workspaceId)
      })
    }, timing.reviewDelayMs)
  )
}

export default function activate(orca: OrcaWorkerApi): void {
  const { handle } = orca.panels

  const open = async (workspaceId?: string): Promise<Workspace> => {
    const ws = await workspaceOf(orca, workspaceId)
    if (!(await load(ws))) await run(orca, ws)
    await openTab(orca, ws)
    return ws
  }
  const review = async (workspaceId?: string): Promise<Workspace> => {
    const ws = await workspaceOf(orca, workspaceId)
    await run(orca, ws)
    await openTab(orca, ws)
    return ws
  }

  handle('review.run', async ({ workspaceId }) => {
    await review(workspaceId)
    return { ok: true }
  })
  handle('review.open', async ({ workspaceId }) => {
    await open(workspaceId)
    return { ok: true }
  })
  handle('review.fix', async ({ workspaceId, ids }) =>
    fix(orca, await workspaceOf(orca, workspaceId), ids, 1)
  )
  handle('review.ask', async ({ workspaceId, question, findingId, hunkId }) => {
    const { ws, review } = await reviewOf(orca, workspaceId)
    const asked = String(question ?? '').trim().slice(0, 4000)
    if (!asked) throw new Error('Type a question first')
    // The finding and hunk are looked up here: the tab only names them.
    const prompt = askPrompt(review, asked, {
      finding: review.findings.find((f) => f.id === findingId),
      hunk: review.hunks.find((h) => h.id === hunkId)
    })
    const { terminalId } = await launchAgent(orca, ws, prompt)
    await orca.host.call('terminal.focus', { terminalId }).catch(() => undefined)
    return { terminalId }
  })
  handle('review.setStatus', async ({ workspaceId, id, status }) => {
    if (status !== 'open' && status !== 'dismissed') throw new Error('Unknown status')
    const { ws, review } = await reviewOf(orca, workspaceId)
    const finding = review.findings.find((f) => f.id === id)
    if (status === 'dismissed' && finding && !finding.source) {
      const memory = rememberDismissed(await loadMemory(orca, ws), finding)
      await saveMemory(orca, ws, memory).catch((e: unknown) => orca.log(`review memory: ${message(e)}`))
    }
    await save(orca, ws, {
      ...review,
      findings: review.findings.map((f) => (f.id === id && f.status !== 'fixing' ? { ...f, status } : f))
    })
    return { ok: true }
  })

  handle('review.enableVerification', async ({ workspaceId, command }) => {
    const clean = command.trim()
    if (!clean || clean.length > 500 || /[\r\n]/.test(clean)) throw new Error('Verification commands are one line of at most 500 characters')
    const { ws, review } = await reviewOf(orca, workspaceId)
    await orca.host.call('storage.set', { key: await verifyKey(ws), value: clean })
    if (review.verification?.round === review.round && review.verification.command === clean && review.verification.status === 'running') return { ok: true }
    const run: VerificationRun = { round: review.round, command: clean, status: 'running', startedAt: Date.now(), source: 'repository' }
    const now = (await load(ws)) ?? review
    await save(orca, ws, { ...now, verification: run })
    void runVerification(orca, ws, run).catch((e: unknown) => orca.log(`verification in ${ws.name}: ${message(e)}`))
    return { ok: true }
  })
  handle('review.disableVerification', async ({ workspaceId }) => {
    const { ws } = await reviewOf(orca, workspaceId)
    await orca.host.call('storage.delete', { key: await verifyKey(ws) })
    return { ok: true }
  })
  handle('review.openFile', async ({ workspaceId, path, line }) => {
    const { ws, review } = await reviewOf(orca, workspaceId)
    // Only a file of the reviewed change, never a path the tab made up.
    if (!review.files.some((f) => f.path === path && f.status !== 'deleted'))
      throw new Error('That file is not part of this review')
    // Orca's CLI opens at a line, the host call does not: it is the fallback.
    if (!(Number.isInteger(line) && line && line > 0 && (await openAt(ws.path, path, line))))
      await orca.host.call('editor.open', { workspaceId: ws.id, path })
    return { ok: true }
  })
  handle('review.refresh', async ({ workspaceId }) => {
    await syncPr(orca, await workspaceOf(orca, workspaceId))
    return { ok: true }
  })
  handle('review.checks', async () => {
    await orca.host.call('commands.run', { action: 'sidebar.checks.toggle' })
    return { ok: true }
  })
  handle('review.comment', async ({ workspaceId, hunkId, line, text }) => {
    const { ws, review } = await reviewOf(orca, workspaceId)
    if (review.state === 'reviewing') throw new Error('Wait for the review to finish before commenting')
    const added = addComment(review, hunkId, line, String(text ?? ''))
    if (!added) throw new Error('Type a comment on a line the diff shows')
    await save(orca, ws, added.review)
    return { id: added.id }
  })
  handle('review.submit', async ({ workspaceId, event, body, ids }) => {
    if (event !== 'COMMENT' && event !== 'APPROVE' && event !== 'REQUEST_CHANGES') throw new Error('Unknown kind of review')
    const ws = await workspaceOf(orca, workspaceId)
    // Read again first: whether findings may go on their lines depends on what is pushed right now.
    const review = await syncPr(orca, ws)
    const pr = review?.pr
    if (!review || !pr) throw new Error('This workspace has no pull request on GitHub or merge request on GitLab')
    if (pr.state !== 'open' && pr.state !== 'draft') throw new Error(`The ${prNoun(pr)} ${prRef(pr)} is ${pr.state}`)
    if (pr.mine && event !== 'COMMENT') throw new Error('GitHub takes only comments on your own pull request')
    const chosen = postable(review).filter((f) => Array.isArray(ids) && ids.includes(f.id))
    const words = String(body ?? '').slice(0, 20_000)
    const draft = reviewDraft(review, words, chosen)
    if (event !== 'APPROVE' && !draft.body && draft.comments.length === 0) throw new Error('Write a comment or choose a finding first')
    const sent = await postReview(ws.path, pr, event, draft)
    // GitLab takes a review in parts: when a later part failed, only what went is marked as sent.
    const went = new Set(sent.error ? sent.inline : chosen.map((f) => f.id))
    const now = (await load(ws)) ?? review
    await save(orca, ws, { ...now, findings: now.findings.map((f) => (went.has(f.id) ? { ...f, posted: true } : f)) })
    // The decision and the threads changed: read them back.
    await syncPr(orca, ws).catch((e: unknown) => orca.log(`${prNoun(pr)}: ${message(e)}`))
    if (sent.error) throw new Error(sent.error)
    return { url: sent.url, inline: sent.inline.length }
  })
  handle('review.state', async (): Promise<PanelState> => {
    const ws = await workspaceOf(orca).catch(() => null)
    if (!ws) return { workspace: null, review: null }
    const r = await load(ws)
    return {
      workspace: { id: ws.id, name: ws.name },
      review: r && {
        state: r.state,
        // Left out when there is none: Orca refuses an answer that holds an undefined.
        ...(r.error ? { error: r.error } : {}),
        branch: r.branch,
        base: r.base,
        round: r.round,
        summary: r.summary,
        findings: r.findings,
        ...(r.pr ? { pr: r.pr } : {}),
        ...(r.verification ? { verification: r.verification } : {}),
        phase: phaseOf(r)
      }
    }
  })

  orca.commands.register('review', async () => {
    const ws = await review()
    return `Reviewing ${ws.name}. The review tab fills in when the reviewer answers.`
  })
  orca.commands.register('open', async () => `Review of ${(await open()).name}`)
  orca.commands.register('fix', async () => {
    const ws = await workspaceOf(orca)
    await fix(orca, ws, undefined, 1)
    return `An agent is fixing the open findings in ${ws.name}. They are re-checked when it finishes.`
  })

  // Only this plugin's own launches, and only while one is in flight: every other launch passes.
  orca.hooks.on('agent.launch.before', (event, next) => {
    if (launchModel && event.agent === 'claude')
      return next({ ...event, env: { ...event.env, ANTHROPIC_MODEL: launchModel } })
  })

  // Explicit saves keep an existing review fresh while the person works. The hook never rewrites
  // or refuses text; it only schedules a debounced review after the write has landed.
  orca.hooks.on('editor.save.before', (event, next) => {
    const parts = event.path.replace(/\\/g, '/').split('/')
    if (event.workspaceId && !parts.includes('.orca')) scheduleSavedReview(orca, event.workspaceId)
    return next(event)
  })

  orca.events.on('workspace.changed', () => showStatus(orca))
  orca.events.on('agent.status.changed', async (e) => {
    if (!e.terminalId || !e.workspaceListId || (e.state !== 'working' && e.state !== 'done')) return
    const ws = await workspaceOf(orca, e.workspaceListId).catch(() => null)
    const review = ws && (await load(ws))
    if (!ws || !review?.fix || review.fix.terminalId !== e.terminalId) return
    orca.log(`fixing agent in ${ws.name}: ${e.state}`)
    // Orca reports done for an instant while an agent starts and between its steps, so a done
    // counts only once the agent has worked, stays done for a while, and Orca still says so.
    clearTimeout(settling.get(ws.id))
    if (e.state === 'working') {
      if (!review.fix.working) await save(orca, ws, { ...review, fix: { ...review.fix, working: true } })
    } else if (review.fix.working) settle(ws, e.terminalId)
  })

  const settle = (ws: Workspace, terminalId: string): void => {
    settling.set(
      ws.id,
      setTimeout(() => void recheck(ws, terminalId).catch((err: unknown) => orca.log(`re-check: ${message(err)}`)), timing.settleMs)
    )
  }

  const recheck = async (ws: Workspace, terminalId: string): Promise<void> => {
    const fix = (await load(ws))?.fix
    const { agents } = await orca.host.call('agents.list', { workspaceId: ws.id })
    const agent = agents.find((a) => a.terminalId === terminalId)
    // A closed terminal is as done as an idle one.
    if (fix?.terminalId === terminalId && (!agent || agent.state === 'done')) await run(orca, ws, fix.round)
  }

  // No review survives a worker restart: say so in files a dead run left "reviewing".
  void orca.host
    .call('workspace.list')
    .then(async ({ workspaces }) => {
      for (const w of workspaces) {
        const ws = { id: w.id, name: w.name, path: w.path }
        const r = (!w.hostId || w.hostId === 'local') && !running.has(w.id) ? await load(ws) : null
        if (r?.state === 'reviewing')
          await save(orca, ws, {
            ...r,
            state: 'error',
            error: 'The review was interrupted: review again',
            ...(r.verification?.status === 'running'
              ? { verification: { ...r.verification, status: 'error' as const, error: 'The verification was interrupted', finishedAt: Date.now() } }
              : {})
          })
        else if (r?.verification?.status === 'running')
          await save(orca, ws, {
            ...r,
            verification: { ...r.verification, status: 'error', error: 'The verification was interrupted', finishedAt: Date.now() }
          })
        // The wait for a fixing agent to stay done was in memory too: take it up again, or a fix
        // whose agent finished during the restart stays "fixing" for good.
        if (r?.fix?.working) settle(ws, r.fix.terminalId)
      }
    })
    .catch((e: unknown) => orca.log(`startup: ${message(e)}`))
}
