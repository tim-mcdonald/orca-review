// The plugin's worker: reviews a workspace's diff with a read-only agent, keeps the result in a
// file the review tab shows, sends findings to an agent to fix, and re-checks when it is done.
// The review file is the only state, so a worker restart loses nothing but a review in flight.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { parseDiff } from './diff'
import { canonicalJson, integrityStorageKey, isObj, plural } from './integrity'
import { baseFile, collectDiff, commonGitDir, exec, headOf, hideReviewDir } from './git'
import { hasAgentLaunchCatalog, launchAgentWithPreferences, readAgentCatalog, readAgentModels } from './agent-launch'
import { askReviewer, withReviewerMirror } from './reviewer'
import { askOrcaTerminalReviewer, closeInFlightTerminalReviewers, closeRecordedTerminalReviewers, terminalReviewerAgent } from './terminal-reviewer'
import { addComment, applyReply, askPrompt, counts, coverageGaps, coverageOf, fixPrompt, fixTargets, forgetDismissed, MAX_REVIEW_CALLS, mergeReplies, mergeThreads, overviewPrompt, phaseOf, postable, prNoun, prRef, rememberDismissed, reviewDraft, reviewParts, reviewPrompt, type DismissedPattern } from './guide'
import { branchHasNoPr, loadPr, openAt, postReview } from './pr'
import { rejectWorkspaceLinks } from './workspace-paths'
import { REVIEW_DIR, REVIEW_FILE, SCHEMA, type PanelState, type Review, type VerificationRun } from './protocol'

type Workspace = { id: string; name: string; path: string }

/** Reviews in flight, by workspace id. */
const running = new Map<string, Promise<void>>()
const verifying = new Map<string, Promise<void>>()
/** Which part of a split review is being read, by workspace id, for the panel. */
const progress = new Map<string, string>()
/** Workspaces where a review or a fix is starting: taken before the first await, so two presses
 *  (a double click, or the panel and the tab) never start two reviewers or two fixing agents. */
const starting = new Set<string>()
/** Read-modify-write chains of each workspace's review file, so a slow launch or forge read cannot
 *  let one caller overwrite another caller's already-saved change. */
const mutating = new Map<string, Promise<void>>()

async function chained<T>(locks: Map<string, Promise<void>>, key: string, change: () => Promise<T>): Promise<T> {
  const before = locks.get(key) ?? Promise.resolve()
  const now = before.then(change)
  const kept = now.then(
    () => undefined,
    () => undefined
  )
  locks.set(key, kept)
  try {
    return await now
  } finally {
    if (locks.get(key) === kept) locks.delete(key)
  }
}

async function serialized<T>(ws: Workspace, change: () => Promise<T>): Promise<T> {
  return chained(mutating, ws.id, change)
}

/** Dismissal memory is shared by every worktree of one repository, so it has its own key-based chain. */
const memoryMutating = new Map<string, Promise<void>>()

/** For tests: resolves once no review is starting or in flight. */
export async function settled(): Promise<void> {
  while (running.size > 0 || starting.size > 0 || mutating.size > 0 || verifying.size > 0) {
    await Promise.all([...running.values(), ...mutating.values(), ...verifying.values()])
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** How long a fixing agent must stay done before its fix is re-checked; tests shorten it. */
export const timing = { settleMs: 15_000 }
/** The pending re-check of each workspace whose fixing agent just went done. */
const settling = new Map<string, ReturnType<typeof setTimeout>>()
/** The latest agent status report the worker has begun handling, by workspace and terminal.
 *  Orca can report a fast-finishing agent before the launch answer reaches us; keeping the order
 *  of those reports closes the gap between saving a fix and latching the agent as working. */
const latestAgentReports = new Map<string, { state: 'working' | 'blocked' | 'waiting' | 'done' }>()
const agentReportKey = (workspaceId: string, terminalId: string): string => `${workspaceId}\0${terminalId}`
const rememberAgentReport = (key: string, state: 'working' | 'blocked' | 'waiting' | 'done'): void => {
  latestAgentReports.delete(key)
  latestAgentReports.set(key, { state })
  // Terminal ids are unique, so this is only a bound for events that never belong to a review fix.
  if (latestAgentReports.size > 200) latestAgentReports.delete(latestAgentReports.keys().next().value as string)
}
/** Terminals of fixing agents: the only ones whose status reports the worker acts on. */
const fixTerminals = new Set<string>()
/** One pull/merge-request submission at a time in a workspace: posting is slow and not atomic. */
const submitting = new Set<string>()
/** The orca this worker was activated with: deactivate has no argument of its own. */
let workerApi: OrcaWorkerApi | undefined
/** Set by deactivate: an agent report landing during shutdown must not schedule a re-check. */
let stopping = false

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))

async function readSettings(orca: OrcaWorkerApi) {
  const all = await orca.settings.get()
  const text = (key: string): string => (typeof all[key] === 'string' ? all[key].trim() : '')
  const agent = text('agent') || 'claude'
  const reviewerAgent = text('reviewerAgent') || 'claude'
  const model = text('model')
  const reviewerLaunchAgent = terminalReviewerAgent(reviewerAgent) ?? (reviewerAgent === 'agy' ? 'antigravity' : reviewerAgent)
  return {
    agent,
    reviewerAgent,
    model,
    // Model syntax is agent-specific, so the reviewer model carries over only for the same agent.
    fixModel: text('fixModel') || (agent === reviewerLaunchAgent ? model : ''),
    reviewerEffort: text('reviewerEffort'),
    fixEffort: text('fixEffort'),
    baseBranch: text('baseBranch'),
    extraInstructions: text('extraInstructions'),
    // NaN would survive Math.max, so it is checked first; the cap keeps a typo from starting many agents.
    fixRounds: typeof all.fixRounds === 'number' && !Number.isNaN(all.fixRounds) ? Math.min(5, Math.max(1, Math.floor(all.fixRounds))) : 1,
    verifyCommand: text('verifyCommand')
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

const isStr = (v: unknown): v is string => typeof v === 'string'
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isBool = (v: unknown): v is boolean => typeof v === 'boolean'
const optStr = (v: unknown): boolean => v === undefined || isStr(v)
const optNum = (v: unknown): boolean => v === undefined || isNum(v)
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr)
const oneOf = <T extends string>(v: unknown, values: readonly T[]): v is T => typeof v === 'string' && (values as readonly string[]).includes(v)

/** Deep enough that a malformed file cannot smuggle a wrong-shaped value into a later prompt or post. */
function validReview(review: unknown, ws: Workspace): review is Review {
  if (!isObj(review) || review.schema !== SCHEMA || review.workspaceId !== ws.id) return false
  if (![review.branch, review.base, review.baseSha, review.headSha, review.summary].every(isStr)) return false
  if (!isBool(review.dirty) || !oneOf(review.state, ['reviewing', 'ready', 'error'] as const)) return false
  if (![review.startedAt, review.round, review.nextFinding].every(isNum) || !Number.isInteger(review.round) || (review.round as number) < 1) return false
  if (![review.files, review.hunks, review.groups, review.findings].every(Array.isArray)) return false
  const files = review.files as unknown[]
  const hunks = review.hunks as unknown[]
  const groups = review.groups as unknown[]
  const findings = review.findings as unknown[]
  if (!optStr(review.headNow) || !optStr(review.error) || !optNum(review.finishedAt)) return false
  for (const f of files) {
    if (!isObj(f) || !isStr(f.path) || !oneOf(f.status, ['added', 'deleted', 'modified', 'renamed'] as const)) return false
    if (!isNum(f.adds) || !isNum(f.dels) || !strings(f.hunks) || !optStr(f.from) || !optStr(f.unreviewed)) return false
    if (f.skipped !== undefined && !oneOf(f.skipped, ['binary', 'lockfile', 'large', 'unreviewed'] as const)) return false
    if (f.modeChange !== undefined && (!isObj(f.modeChange) || !isStr(f.modeChange.from) || !isStr(f.modeChange.to))) return false
  }
  for (const h of hunks)
    if (!isObj(h) || !isStr(h.id) || !isStr(h.file) || !isNum(h.oldStart) || !isNum(h.newStart) || !strings(h.lines)) return false
  for (const g of groups)
    if (!isObj(g) || !isStr(g.title) || !isStr(g.explanation) || !strings(g.hunks)) return false
  for (const f of findings) {
    if (!isObj(f) || !isStr(f.id) || !oneOf(f.severity, ['bug', 'warning', 'info'] as const)) return false
    if (!isStr(f.title) || !isStr(f.detail) || !isStr(f.file) || !oneOf(f.status, ['open', 'fixing', 'fixed', 'dismissed'] as const)) return false
    if (!optStr(f.suggestion) || !optStr(f.note) || !optStr(f.author) || !optStr(f.url)) return false
    if (f.line !== undefined && (!isNum(f.line) || !Number.isInteger(f.line) || f.line < 1)) return false
    if (f.source !== undefined && !oneOf(f.source, ['you', 'pr'] as const)) return false
    if (f.posted !== undefined && !isBool(f.posted)) return false
  }
  if (review.pr !== undefined) {
    const pr = review.pr
    if (!isObj(pr) || !isNum(pr.number) || !isStr(pr.title) || !isStr(pr.url) || !oneOf(pr.state, ['open', 'draft', 'merged', 'closed'] as const)) return false
    if (!isStr(pr.author) || !isStr(pr.base) || !isStr(pr.headSha) || !oneOf(pr.decision, ['approved', 'changes_requested', 'review_required', ''] as const)) return false
    if (!isObj(pr.checks) || ![pr.checks.passing, pr.checks.failing, pr.checks.pending].every(isNum) || !isBool(pr.mine)) return false
    if (pr.gitlab !== undefined && (!isObj(pr.gitlab) || !isStr(pr.gitlab.base) || !isStr(pr.gitlab.start))) return false
  }
  if (review.risk !== undefined) {
    const risk = review.risk
    if (!isObj(risk) || !oneOf(risk.level, ['low', 'medium', 'high', 'critical'] as const) || !isStr(risk.explanation)) return false
  }
  if (review.coverage !== undefined) {
    const c = review.coverage
    if (!isObj(c) || ![c.files, c.hunks, c.promptHunks, c.deferredHunks, c.excludedFiles, c.largeFiles, c.unreviewedFiles, c.modeChanges, c.changedLines].every(isNum)) return false
    if (!optNum(c.modelGroupedHunks)) return false
  }
  if (review.verificationPlan !== undefined) {
    if (!Array.isArray(review.verificationPlan)) return false
    for (const step of review.verificationPlan as unknown[])
      if (!isObj(step) || !isStr(step.title) || !isStr(step.why) || !optStr(step.command)) return false
  }
  if (review.verification !== undefined) {
    const v = review.verification
    if (!isObj(v) || !isNum(v.round) || !isStr(v.command) || !oneOf(v.status, ['running', 'passed', 'failed', 'error'] as const) || !isNum(v.startedAt)) return false
    if (!optNum(v.finishedAt) || !optNum(v.durationMs) || !optNum(v.exitCode) || !optStr(v.output) || !optStr(v.error)) return false
  }
  if (review.fix !== undefined) {
    const fix = review.fix
    if (!isObj(fix) || !isStr(fix.terminalId) || !strings(fix.ids) || !isNum(fix.round) || !isBool(fix.working) || !optNum(fix.startedAt)) return false
  }
  return true
}

type StoredReview = Review & { integrity?: string }

/** A review file exists but cannot be trusted: its callers tell the person instead of treating it as "no review". */
export class ReviewRejected extends Error {
  /** False when the failure may be transient (a read error), so replacing the file could lose a good review. */
  constructor(text: string, readonly replaceable = true) {
    super(text)
  }
}

async function integritySecret(orca: OrcaWorkerApi, ws: Workspace, create: boolean): Promise<string | null> {
  const key = integrityStorageKey(ws.id)
  // A failed read is an error, not "no key": creating then would overwrite the real key and invalidate every signed review.
  const answer = await orca.host.call('storage.get', { key })
  if (typeof answer?.value === 'string' && /^[0-9a-f]{64}$/.test(answer.value)) return answer.value
  // A stored value of another shape is damage to keep, not an absence to fill.
  if (!create || (answer?.value !== undefined && answer.value !== null)) return null
  const secret = randomBytes(32).toString('hex')
  await orca.host.call('storage.set', { key, value: secret })
  return secret
}

// The key is the 32 bytes the hex secret encodes: the editor tab decodes it the same way.
export const signatureOf = (review: Review, secret: string): string =>
  createHmac('sha256', Buffer.from(secret, 'hex')).update(canonicalJson(review)).digest('hex')

const sameTag = (a: string, b: string): boolean => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

const REJECTED = 'It was left as it is: choose Review again to replace it with a new review.'

/** The saved review, or null when there is none. A file that exists but fails any check throws ReviewRejected. */
async function load(orca: OrcaWorkerApi, ws: Workspace): Promise<Review | null> {
  let text: string
  try {
    text = await readFile(join(ws.path, REVIEW_FILE), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw new ReviewRejected(`The review file could not be read (${message(e)}); it was left as it is.`, false)
  }
  let stored: StoredReview
  try {
    stored = JSON.parse(text) as StoredReview
  } catch {
    throw new ReviewRejected(`The review file is not valid JSON. ${REJECTED}`)
  }
  const secret = await integritySecret(orca, ws, false).catch((e: unknown) => {
    throw new ReviewRejected(`The review key could not be read (${message(e)}); the review was not changed.`, false)
  })
  if (!secret) throw new ReviewRejected(`The key that signs this workspace's review is missing. ${REJECTED}`)
  if (typeof stored?.integrity !== 'string') throw new ReviewRejected(`The review file is unsigned. ${REJECTED}`)
  const { integrity, ...unsigned } = stored
  if (!sameTag(integrity, signatureOf(unsigned as Review, secret))) throw new ReviewRejected(`The review file failed its integrity check (edited or corrupt). ${REJECTED}`)
  if (!validReview(unsigned, ws)) throw new ReviewRejected(`The review file does not match this plugin's format. ${REJECTED}`)
  return unsigned
}

/** For an explicit new review only: an untrusted file is replaced, and nothing in it is carried over. */
const loadOrDiscard = (orca: OrcaWorkerApi, ws: Workspace): Promise<Review | null> =>
  load(orca, ws).catch((e: unknown) => {
    if (!(e instanceof ReviewRejected) || !e.replaceable) throw e
    orca.log(`review in ${ws.name}: replacing an untrusted review file: ${e.message}`)
    return null
  })

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')

/** Stable across worktrees of one repository on this computer; never derivable back to its path. */
async function repoHash(ws: Workspace): Promise<string> {
  const common = await commonGitDir(ws.path).catch(() => '')
  const id = common ? resolve(ws.path, common) : resolve(ws.path)
  return sha(id).slice(0, 24)
}

const memoryKey = async (ws: Workspace): Promise<string> => `dismissed:${await repoHash(ws)}`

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

async function loadMemory(orca: OrcaWorkerApi, ws: Workspace, key?: string): Promise<DismissedPattern[]> {
  const storageKey = key ?? (await memoryKey(ws))
  const answer = await orca.host.call('storage.get', { key: storageKey }).catch(() => null)
  return memoryValue(answer?.value)
}

async function saveMemory(orca: OrcaWorkerApi, ws: Workspace, memory: readonly DismissedPattern[], key?: string): Promise<void> {
  await orca.host.call('storage.set', { key: key ?? (await memoryKey(ws)), value: [...memory] })
}

async function save(orca: OrcaWorkerApi, ws: Workspace, review: Review): Promise<void> {
  // A link at any of these would have the worker write outside the workspace.
  await rejectWorkspaceLinks(ws.path, ['.orca', REVIEW_DIR, REVIEW_FILE])
  const secret = await integritySecret(orca, ws, true)
  if (!secret) throw new Error('The review state key is unavailable')
  const stored: StoredReview = { ...review, integrity: signatureOf(review, secret) }
  await mkdir(join(ws.path, REVIEW_DIR), { recursive: true })
  // The directories could have been swapped for links between the check above and now.
  await rejectWorkspaceLinks(ws.path, ['.orca', REVIEW_DIR])
  const real = await realpath(ws.path)
  const inside = await realpath(join(ws.path, REVIEW_DIR))
  if (!inside.startsWith(real + sep)) throw new Error(`${REVIEW_DIR} in this workspace resolves outside it: remove it first`)
  // Write a sibling and rename it over the review: a crash can lose this update, not leave half a file.
  const tmp = join(ws.path, REVIEW_DIR, `.review.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  try {
    await writeFile(tmp, `${JSON.stringify(stored)}\n`, { flag: 'wx' })
    await rename(tmp, join(ws.path, REVIEW_FILE))
  } catch (e) {
    await unlink(tmp).catch(() => undefined)
    throw e
  }
  orca.panels.post('review.changed', { workspaceId: ws.id })
  void showStatus(orca).catch(() => undefined)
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
  await serialized(ws, async () => {
    const now = await load(orca, ws)
    // A newer review or replacement run owns the file now.
    if (now?.round !== run.round || now.verification?.startedAt !== run.startedAt || now.verification.command !== run.command) return
    await save(orca, ws, { ...now, verification: next })
  })
}

async function showStatus(orca: OrcaWorkerApi): Promise<void> {
  const ws = await workspaceOf(orca).catch(() => null)
  let rejected = false
  const review = ws && (await load(orca, ws).catch(() => ((rejected = true), null)))
  const c = counts(review?.findings ?? [])
  const gaps = coverageGaps(review?.coverage)
  const bar = rejected
    ? ({ text: 'Review file rejected', tone: 'danger' } as const)
    : !review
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
                : gaps.length > 0
                  ? ({ text: 'Partial review', tone: 'warning' } as const)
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
    if (fixRound === 0 && (await loadOrDiscard(orca, ws))?.fix) throw new Error('An agent is fixing findings here: review again when it is done')
    await start(orca, ws, fixRound)
  } catch (e) {
    // A re-check that never started cleared nothing: give the fix's findings back, or they stay
    // "fixing" and every later fix is refused.
    if (fixRound > 0)
      await serialized(ws, async () => {
        const now = await load(orca, ws)
        if (now?.fix)
          await save(orca, ws, {
            ...now,
            state: 'error',
            error: message(e),
            fix: undefined,
            findings: now.findings.map((f) => (f.status === 'fixing' ? { ...f, status: 'open' as const } : f))
          })
      })
    throw e
  } finally {
    starting.delete(ws.id)
  }
}

async function start(orca: OrcaWorkerApi, ws: Workspace, fixRound: number): Promise<void> {
  const settings = await readSettings(orca)
  const verifyCommand = settings.verifyCommand
  // An unsandboxed terminal reviewer gets one prompt: several would open several terminals.
  const calls = terminalReviewerAgent(settings.reviewerAgent) ? 1 : MAX_REVIEW_CALLS
  const found = await loadPr(ws.path, true)
  // A pull request is reviewed against the branch it merges into, which is not always the default one.
  const diff = await collectDiff(ws.path, settings.baseBranch, found ? `origin/${found.pr.base}` : undefined)
  // The command runs the repo's code unsandboxed: only on a pull request read now and the person's own,
  // or a branch the forges positively say has none. A pull request saved by an earlier review is not proof.
  const verify = !!verifyCommand && (found ? found.pr.mine : await branchHasNoPr(ws.path))
  if (verifyCommand && !verify)
    orca.log(`verification in ${ws.name}: skipped, ${found ? `the code is from ${found.pr.author || 'another author'}'s ${prNoun(found.pr)}` : 'the pull request lookup failed'}`)
  const parsed = parseDiff(diff.patch)
  const files = [...parsed.files, ...diff.excluded]
  const hunks = parsed.hunks
  await hideReviewDir(ws.path).catch((e: unknown) => orca.log(`git exclude: ${message(e)}`))
  // The diff reads can be slow. Load and replace the prior review only inside the workspace's
  // mutation chain, so a refresh or comment saved meanwhile cannot overwrite this new review or be lost by it.
  const { started, carried, converged } = await serialized(ws, async () => {
    const previous = await (fixRound === 0 ? loadOrDiscard(orca, ws) : load(orca, ws))
    // Findings carry over on the same branch, so the reviewer says which ones the code now fixes.
    const carried = previous?.branch === diff.branch ? previous : null
    const round = (carried?.round ?? 0) + 1
    const coverage = coverageOf({ files, hunks }, fixRound > 0 && carried?.state === 'ready' ? carried.hunks : undefined, calls)
    // A reverted or reset branch leaves an empty diff: with a review already saved, converge it
    // to clean so its findings can settle; with none, there is simply nothing to review.
    if (files.length === 0) {
      if (!previous) throw new Error(`No changes against ${diff.base}`)
      const now = Date.now()
      const cleared: Review = {
        schema: SCHEMA,
        workspaceId: ws.id,
        branch: diff.branch,
        base: diff.base,
        baseSha: diff.baseSha,
        headSha: diff.headSha,
        dirty: diff.dirty,
        headNow: diff.headSha,
        // A failed read (offline, signed out) keeps the pull request already known.
        ...(found ? { pr: found.pr } : carried?.pr ? { pr: carried.pr } : {}),
        state: 'ready',
        startedAt: now,
        finishedAt: now,
        round,
        summary: `The diff is now empty: nothing differs from ${diff.base}, so the earlier findings no longer apply.`,
        files: [],
        hunks: [],
        groups: [],
        findings: [],
        coverage,
        ...(verify ? { verification: { round, command: verifyCommand, status: 'running' as const, startedAt: now } } : {}),
        nextFinding: carried?.nextFinding ?? 1
      }
      // Only threads that were read: a failed read must not pass for "all resolved".
      const started = found?.threads ? mergeThreads(cleared, found.threads) : cleared
      await save(orca, ws, started)
      return { started, carried, converged: true }
    }
    const fresh: Review = {
      schema: SCHEMA,
      workspaceId: ws.id,
      branch: diff.branch,
      base: diff.base,
      baseSha: diff.baseSha,
      headSha: diff.headSha,
      dirty: diff.dirty,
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
      coverage,
      ...(verify ? { verification: { round, command: verifyCommand, status: 'running' as const, startedAt: Date.now() } } : {}),
      nextFinding: carried?.nextFinding ?? 1
    }
    // Only threads that were read: a failed read must not pass for "all resolved".
    const started = found?.threads ? mergeThreads(fresh, found.threads) : fresh
    await save(orca, ws, started)
    return { started, carried, converged: false }
  })
  if (started.verification) {
    const run = started.verification
    // A run still going in this workspace finishes first: two runs must not race to write the result.
    const before = verifying.get(ws.id)
    const verification = (before ? before.then(() => runVerification(orca, ws, run)) : runVerification(orca, ws, run)).catch((e: unknown) =>
      orca.log(`verification in ${ws.name}: ${message(e)}`)
    )
    verifying.set(ws.id, verification)
    void verification.finally(() => {
      if (verifying.get(ws.id) === verification) verifying.delete(ws.id)
    })
  }
  // Nothing left to ask a reviewer about: the clean review saved above is the whole result.
  if (converged) return
  // Repository instructions are read from the base branch: the change under review cannot rewrite its own review rules.
  const [memory, repoInstructions] = await Promise.all([
    loadMemory(orca, ws),
    baseFile(ws.path, diff.base, '.reviewloop.md')
  ])
  const instructions = [settings.extraInstructions, repoInstructions].filter(Boolean).join('\n\n')

  const job = async (): Promise<void> => {
    // Narrowed only for the re-check after a fix, and only if the last review finished:
    // "Review again" and a retry after a failure read the whole change.
    const lastHunks = fixRound > 0 && carried?.state === 'ready' ? carried.hunks : undefined
    const parts = reviewParts(started, lastHunks, calls)
    const prompt = (part: number): string => reviewPrompt(started, instructions, lastHunks, memory, calls, part)
    const terminalAgent = terminalReviewerAgent(settings.reviewerAgent)
    let outcome: { reply: string } | { replies: (string | undefined)[]; overall?: string } | { error: string }
    try {
      // An unsandboxed agent must not read code someone else wrote to steer it.
      if (terminalAgent && !started.pr && !(await branchHasNoPr(ws.path)))
        throw new Error(
          `terminal:${terminalAgent} is not read-only, and this branch's pull request could not be looked up. Retry when gh/glab are signed in and online, or choose a read-only reviewer.`
        )
      if (terminalAgent && started.pr && !started.pr.mine)
        throw new Error(
          `terminal:${terminalAgent} is not read-only, so it is refused for ${prNoun(started.pr)} ${prRef(started.pr)} by ${started.pr.author || 'another author'}. Choose a read-only reviewer.`
        )
      if (parts.length > 1)
        outcome = await withReviewerMirror(ws.path, settings.reviewerAgent, (mirror) =>
          reviewInParts(orca, ws, started, parts, prompt, (text) => askReviewer(ws.path, text, settings.model, settings.reviewerAgent, mirror))
        )
      else
        outcome = {
          reply: terminalAgent
            ? await askOrcaTerminalReviewer(orca, ws, prompt(0), terminalAgent, {
                model: settings.model,
                effort: settings.reviewerEffort
              })
            : await askReviewer(ws.path, prompt(0), settings.model, settings.reviewerAgent)
        }
    } catch (e) {
      outcome = { error: message(e) }
    }
    // The reviewer can be slow. Apply its answer to the latest saved review inside the workspace's
    // mutation chain: a dismissal, comment or verification result saved meanwhile is preserved.
    const done = await serialized(ws, async () => {
      const now = (await load(orca, ws)) ?? started
      const failedReview = (error: string): Review => ({
        ...now,
        state: 'error',
        error,
        // The diff still shows. Findings an agent was fixing go back to open for the next review.
        findings: now.findings.map((f) => (f.status === 'fixing' ? { ...f, status: 'open' as const } : f))
      })
      let next: Review
      if (!('error' in outcome)) {
        try {
          const reviewed = 'reply' in outcome ? applyReply(now, outcome.reply) : mergeReplies(now, parts, outcome.replies, outcome.overall)
          next = { ...reviewed, state: 'ready' as const }
        } catch (e) {
          next = failedReview(message(e))
        }
      } else next = failedReview(outcome.error)
      next.finishedAt = Date.now()
      await save(orca, ws, next)
      return next
    })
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
    // Objective proof lands before the next agent run, but a slow command must not keep this review busy.
    if (done.state === 'ready' && fixRound > 0 && fixRound < settings.fixRounds) {
      const continueFix = async (): Promise<void> => {
        const latest = await load(orca, ws)
        if (!latest || latest.round !== done.round || latest.state !== 'ready' || latest.fix) return
        if (fixTargets(latest).length > 0) await fix(orca, ws, undefined, fixRound + 1)
      }
      if (done.verification?.round === done.round && done.verification.status === 'running') {
        const pending = verifying.get(ws.id)
        if (pending) void pending.then(continueFix).catch((e: unknown) => orca.log(`automatic fix in ${ws.name}: ${message(e)}`))
        else await continueFix()
      } else if (fixTargets(done).length > 0) await fix(orca, ws, undefined, fixRound + 1)
    }
  }
  running.set(
    ws.id,
    job()
      .catch((e: unknown) => orca.log(`review of ${ws.name}: ${message(e)}`))
      .finally(() => {
        running.delete(ws.id)
      })
  )
}

/**
 * Reads a diff too big for one prompt in parts, two reviewer calls at a time. A failed part is left
 * undefined and the rest go on; only when every part fails does the review fail. When several parts
 * answered, one more short call writes the overall summary from theirs.
 */
async function reviewInParts(
  orca: OrcaWorkerApi,
  ws: Workspace,
  started: Review,
  parts: readonly string[][],
  prompt: (part: number) => string,
  ask: (prompt: string) => Promise<string>
): Promise<{ replies: (string | undefined)[]; overall?: string }> {
  const replies: (string | undefined)[] = parts.map(() => undefined)
  const errors: string[] = []
  let next = 0
  const lane = async (): Promise<void> => {
    for (let part = next++; part < parts.length; part = next++) {
      progress.set(ws.id, `Reviewing part ${part + 1} of ${parts.length}`)
      orca.panels.post('review.changed', { workspaceId: ws.id })
      replies[part] = await ask(prompt(part)).catch((e: unknown) => {
        errors.push(message(e))
        orca.log(`review of ${ws.name}, part ${part + 1}: ${message(e)}`)
        return undefined
      })
    }
  }
  try {
    await Promise.all([lane(), lane()])
  } finally {
    progress.delete(ws.id)
  }
  if (errors.length === parts.length) throw new Error(errors[0])
  if (parts.length - errors.length < 2) return { replies }
  // Unusable part replies or a failed summary call leave the parts' own summaries.
  const overall = await Promise.resolve()
    .then(() => ask(overviewPrompt(mergeReplies(started, parts, replies))))
    .catch(() => undefined)
  return { replies, overall }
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

/** Model environment Orca can carry into a launch without rewriting its command line. */
const LAUNCH_MODEL_ENV: Record<string, string> = {
  claude: 'ANTHROPIC_MODEL',
  devin: 'DEVIN_MODEL'
}

/** The model environment for the agent launch in flight; null when there is none. */
let launchModel: { agent: string; workspaceId: string; env: Record<string, string> } | null = null

/**
 * Starts the agent from Settings in a workspace. Newer Orcas carry model/effort directly;
 * the environment hook remains the fallback on older hosts for the few agents with a safe model variable.
 */
let launchQueue: Promise<unknown> = Promise.resolve()

function launchAgent(orca: OrcaWorkerApi, ws: Workspace, prompt: string): Promise<{ terminalId: string }> {
  // One launch at a time: launchModel is shared, so overlapping launches would clear each other's.
  const launch = async (): Promise<{ terminalId: string }> => {
    const { agent, fixModel, fixEffort } = await readSettings(orca)
    const variable = LAUNCH_MODEL_ENV[agent]
    const hostPreferences = hasAgentLaunchCatalog(orca)
    launchModel =
      !hostPreferences && variable && /^[\w.:[\]-]+$/.test(fixModel)
        ? { agent, workspaceId: ws.id, env: { [variable]: fixModel } }
        : null
    try {
      return await launchAgentWithPreferences(orca, {
        workspaceId: ws.id,
        agent,
        prompt,
        ...(fixModel ? { model: fixModel } : {}),
        ...(fixEffort ? { effort: fixEffort } : {})
      })
    } finally {
      launchModel = null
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
  const review = await load(orca, ws)
  if (!review || review.state !== 'ready') throw new Error('Review this workspace first')
  if (review.fix) throw new Error('An agent is already fixing findings here: review again when it is done')
  const targets = fixTargets(review, ids)
  if (targets.length === 0) throw new Error('No open findings to fix')
  const { terminalId } = await launchAgent(orca, ws, fixPrompt(review, targets))
  if (!terminalId) throw new Error('Orca did not name the agent terminal it launched')
  const fixing = new Set(targets.map((f) => f.id))
  // The launch may have been slow. Mark the findings on the latest review, not the pre-launch copy:
  // a dismissal, comment, verification result or pull-request refresh saved meanwhile must survive.
  try {
    await serialized(ws, async () => {
      const now = await load(orca, ws)
      if (!now) throw new Error('The review file disappeared while the agent launched')
      await save(orca, ws, {
        ...now,
        findings: now.findings.map((f) => (fixing.has(f.id) ? { ...f, status: 'fixing' } : f)),
        fix: { terminalId, ids: [...fixing], round, working: false, startedAt: Date.now() }
      })
    })
    fixTerminals.add(terminalId)
  } catch (e) {
    // The agent is running but not tracked: close it rather than leave an untracked agent editing the workspace.
    await orca.host.call('terminal.close', { terminalId }).catch((err: unknown) => orca.log(`close untracked fixing terminal: ${message(err)}`))
    throw e
  }
  // The agent may have reported a state before the save above, when the status handler ignored it: catch up.
  const { agents } = await orca.host.call('agents.list', { workspaceId: ws.id })
  const agent = agents.find((a) => a.terminalId === terminalId)
  if (!agent || agent.state === 'done') {
    // A CLI that fails immediately can be done before it ever reports working. Do not leave the
    // workspace with a permanent fix record: re-check once it has stayed done for the usual delay.
    settle(orca, ws, terminalId)
  } else {
    await serialized(ws, async () => {
      const now = await load(orca, ws)
      if (now?.fix?.terminalId === terminalId && !now.fix.working)
        await save(orca, ws, { ...now, fix: { ...now.fix, working: true } })
    })
    // A done that arrived before that latch still counts. One that arrives after it reaches the
    // status handler with working already true, so either side of this interleaving is covered.
    if (latestAgentReports.get(agentReportKey(ws.id, terminalId))?.state === 'done') settle(orca, ws, terminalId)
  }
  return { terminalId }
}

function settle(orca: OrcaWorkerApi, ws: Workspace, terminalId: string): void {
  if (stopping) return
  clearTimeout(settling.get(ws.id))
  const timer = setTimeout(() => {
    if (settling.get(ws.id) === timer) settling.delete(ws.id)
    void recheck(orca, ws, terminalId).catch((err: unknown) => orca.log(`re-check: ${message(err)}`))
  }, timing.settleMs)
  settling.set(ws.id, timer)
}

async function recheck(orca: OrcaWorkerApi, ws: Workspace, terminalId: string): Promise<void> {
  const fix = (await load(orca, ws))?.fix
  const { agents } = await orca.host.call('agents.list', { workspaceId: ws.id })
  const agent = agents.find((a) => a.terminalId === terminalId)
  // A closed terminal is as done as an idle one.
  if (fix?.terminalId === terminalId && (!agent || agent.state === 'done')) {
    // The re-check takes over the fix: its later status reports need no more handling here.
    fixTerminals.delete(terminalId)
    await run(orca, ws, fix.round)
  }
}


/** Restarts the recovery of a fix after the worker itself restarted, even when its agent never
 *  reported working before that restart. */
async function recoverFix(orca: OrcaWorkerApi, ws: Workspace, review: Review): Promise<void> {
  const fix = review.fix
  if (!fix) return
  fixTerminals.add(fix.terminalId)
  if (fix.working) {
    settle(orca, ws, fix.terminalId)
    return
  }
  const poll = async () => (await orca.host.call('agents.list', { workspaceId: ws.id })).agents.find((a) => a.terminalId === fix.terminalId)
  let agent = await poll()
  // Right after a restart agents.list may not be populated yet: absent once is not proof the agent is gone.
  if (!agent) {
    await new Promise((r) => setTimeout(r, Math.min(timing.settleMs, 2000)))
    agent = await poll()
  }
  if (!agent || agent.state === 'done') {
    settle(orca, ws, fix.terminalId)
    return
  }
  await serialized(ws, async () => {
    const now = await load(orca, ws)
    const current = now?.fix
    if (now && current && current.terminalId === fix.terminalId && !current.working)
      await save(orca, ws, { ...now, fix: { ...current, working: true } })
  })
}

/**
 * Reads the pull request and HEAD again and writes what changed into the review file: its state
 * and checks, new commits, and unresolved threads as findings.
 */
async function syncPr(orca: OrcaWorkerApi, ws: Workspace): Promise<Review | null> {
  const [found, headNow] = await Promise.all([loadPr(ws.path), headOf(ws.path).catch(() => undefined)])
  // Read after the slow calls, inside the mutation chain: only these fields are replaced,
  // whatever else was saved meanwhile.
  return serialized(ws, async () => {
    const review = await load(orca, ws)
    if (!review) return null
    // A failed read (offline, signed out) keeps the pull request and the threads already known.
    const seen = found ? { ...review, pr: found.pr } : review
    // The reviewer's answer is applied to the latest saved review, so threads can merge even while
    // it is running: whichever write lands first is the input to the other.
    const next = found?.threads ? mergeThreads(seen, found.threads) : seen
    const now = { ...next, ...(headNow ? { headNow } : {}) }
    if (JSON.stringify(now) !== JSON.stringify(review)) await save(orca, ws, now)
    return now
  })
}

async function reviewOf(orca: OrcaWorkerApi, workspaceId: string): Promise<{ ws: Workspace; review: Review }> {
  const ws = await workspaceOf(orca, workspaceId)
  const review = await load(orca, ws)
  if (!review) throw new Error('This workspace has no review')
  return { ws, review }
}

export default function activate(orca: OrcaWorkerApi): void {
  workerApi = orca
  stopping = false
  const { handle } = orca.panels

  const open = async (workspaceId?: string): Promise<Workspace> => {
    const ws = await workspaceOf(orca, workspaceId)
    if (!(await load(orca, ws))) await run(orca, ws)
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
  handle('review.cancelFix', async ({ workspaceId }) => {
    const ws = await workspaceOf(orca, workspaceId)
    const review = await load(orca, ws)
    const fix = review?.fix
    if (!fix) throw new Error('No agent is fixing findings here')
    // A terminal that will not close may still be editing: keep the fix tracked and say so.
    await orca.host.call('terminal.close', { terminalId: fix.terminalId }).catch(async (e: unknown) => {
      orca.log(`close fixing terminal: ${message(e)}`)
      // Already gone is as good as closed.
      const { agents } = await orca.host.call('agents.list', { workspaceId: ws.id }).catch(() => ({ agents: [{ terminalId: fix.terminalId }] }))
      if (!agents.some((a) => a.terminalId === fix.terminalId)) return
      throw new Error(`The fixing agent's terminal could not be closed (${message(e)}). Close it yourself, then cancel again.`)
    })
    clearTimeout(settling.get(ws.id))
    settling.delete(ws.id)
    latestAgentReports.delete(agentReportKey(ws.id, fix.terminalId))
    fixTerminals.delete(fix.terminalId)
    await serialized(ws, async () => {
      const now = await load(orca, ws)
      if (!now?.fix || now.fix.terminalId !== fix.terminalId) return
      const ids = new Set(now.fix.ids)
      await save(orca, ws, {
        ...now,
        fix: undefined,
        findings: now.findings.map((f) => (ids.has(f.id) && f.status === 'fixing' ? { ...f, status: 'open' as const } : f))
      })
    })
    return { ok: true }
  })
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
    // A fixing finding keeps its status (the save below refuses to change it), so its memory must not change either.
    if (finding && !finding.source && finding.status !== 'fixing') {
      const key = await memoryKey(ws)
      await chained(memoryMutating, key, async () => {
        const stored = await loadMemory(orca, ws, key)
        await saveMemory(orca, ws, status === 'dismissed' ? rememberDismissed(stored, finding) : forgetDismissed(stored, finding), key)
      }).catch((e: unknown) => orca.log(`review memory: ${message(e)}`))
    }
    await serialized(ws, async () => {
      const now = await load(orca, ws)
      if (!now) throw new Error('This workspace has no review')
      await save(orca, ws, {
        ...now,
        findings: now.findings.map((f) => (f.id === id && f.status !== 'fixing' ? { ...f, status } : f))
      })
    })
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
    const ws = await workspaceOf(orca, workspaceId)
    return serialized(ws, async () => {
      const review = await load(orca, ws)
      if (!review) throw new Error('This workspace has no review')
      if (review.state === 'reviewing') throw new Error('Wait for the review to finish before commenting')
      const added = addComment(review, hunkId, line, String(text ?? ''))
      if (!added) throw new Error('Type a comment on a line the diff shows')
      await save(orca, ws, added.review)
      return { id: added.id }
    })
  })
  handle('review.submit', async ({ workspaceId, event, body, ids }) => {
    if (event !== 'COMMENT' && event !== 'APPROVE' && event !== 'REQUEST_CHANGES') throw new Error('Unknown kind of review')
    const ws = await workspaceOf(orca, workspaceId)
    if (submitting.has(ws.id)) throw new Error('A review submission is already in progress here')
    submitting.add(ws.id)
    try {
      // Read again first: whether findings may go on their lines depends on what is pushed right now.
      const review = await syncPr(orca, ws)
      const pr = review?.pr
      if (!review || !pr) throw new Error('This workspace has no pull request on GitHub or merge request on GitLab')
      if (review.state === 'reviewing') throw new Error('Wait for the review to finish before submitting')
      if (review.state !== 'ready') throw new Error('Review this workspace again before submitting')
      if (pr.state !== 'open' && pr.state !== 'draft') throw new Error(`The ${prNoun(pr)} ${prRef(pr)} is ${pr.state}`)
      if (pr.mine && !pr.gitlab && event !== 'COMMENT') throw new Error('GitHub takes only comments on your own pull request')
      const chosen = postable(review).filter((f) => Array.isArray(ids) && ids.includes(f.id))
      const words = String(body ?? '').slice(0, 20_000)
      const draft = reviewDraft(review, words, chosen)
      if (event !== 'APPROVE' && !draft.body && draft.comments.length === 0) throw new Error('Write a comment or choose a finding first')
      const sent = await postReview(ws.path, pr, event, draft)
      // GitLab takes a review in parts: when a later part failed, only what went is marked as sent.
      const went = new Set(sent.error ? sent.inline : chosen.map((f) => f.id))
      await serialized(ws, async () => {
        const now = await load(orca, ws)
        if (now) await save(orca, ws, { ...now, findings: now.findings.map((f) => (went.has(f.id) ? { ...f, posted: true } : f)) })
      })
      // The decision and the threads changed: read them back.
      await syncPr(orca, ws).catch((e: unknown) => orca.log(`${prNoun(pr)}: ${message(e)}`))
      if (sent.error) throw new Error(sent.error)
      return { url: sent.url, inline: sent.inline.length }
    } finally {
      submitting.delete(ws.id)
    }
  })
  handle('review.agentOptions', async ({ workspaceId, agents: wanted }) => {
    const ws = await workspaceOf(orca, workspaceId)
    const agents = (await readAgentCatalog(orca, ws.id, ws.path)) ?? []
    if (agents.length === 0) return { supported: false, agents: [], models: {} }
    const names = [...new Set((Array.isArray(wanted) ? wanted : []).filter((a): a is string => typeof a === 'string' && a.length > 0))]
    const rows = hasAgentLaunchCatalog(orca)
      ? await Promise.all(
          names.map(async (agent) => [agent, await readAgentModels(orca, ws.id, agent).catch(() => null)] as const)
        )
      : []
    return { supported: true, agents, models: Object.fromEntries(rows.flatMap(([agent, models]) => (models ? [[agent, models]] : []))) }
  })

  handle('review.state', async (): Promise<PanelState> => {
    const ws = await workspaceOf(orca).catch(() => null)
    if (!ws) return { workspace: null, review: null }
    let rejected: string | undefined
    const r = await load(orca, ws).catch((e) => {
      if (!(e instanceof ReviewRejected)) throw e
      rejected = e.message
      return null
    })
    if (rejected)
      return {
        workspace: { id: ws.id, name: ws.name },
        review: { state: 'error', error: rejected, reviewRejected: rejected, branch: '', base: '', round: 0, summary: '', findings: [], phase: 'idle' }
      }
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
        ...(r.coverage ? { coverage: r.coverage } : {}),
        ...(progress.has(ws.id) ? { progress: progress.get(ws.id) } : {}),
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

  // The fallback applies only while a plugin launch is in flight. Orca's hook event has no
  // launch correlation id, so workspace and agent are the narrowest
  // available match; a manual launch of the same agent in the same workspace during the launch
  // itself is indistinguishable on hosts old enough to need this fallback.
  orca.hooks.on('agent.launch.before', (event, next) => {
    if (launchModel?.agent === event.agent && launchModel.workspaceId === event.workspaceId)
      return next({ ...event, env: { ...event.env, ...launchModel.env } })
  })

  orca.events.on('workspace.changed', () => showStatus(orca))
  orca.events.on('agent.status.changed', async (e) => {
    if (!e.terminalId || !e.workspaceListId) return
    const key = agentReportKey(e.workspaceListId, e.terminalId)
    rememberAgentReport(key, e.state)
    // Reviewer and other agents report too: only a fixing agent's status is worth a review file read.
    if (!fixTerminals.has(e.terminalId)) return
    const ws = await workspaceOf(orca, e.workspaceListId).catch(() => null)
    const review = ws && (await load(orca, ws).catch(() => null))
    if (!ws || !review?.fix || review.fix.terminalId !== e.terminalId) return
    orca.log(`fixing agent in ${ws.name}: ${e.state}`)
    // Orca reports done for an instant while an agent starts and between its steps, so a done
    // counts only once the agent has been observed alive, stays done for a while, and Orca still
    // says so. `working` is that "observed alive" latch: blocked and waiting count too, because
    // either can be followed directly by done without another working event.
    clearTimeout(settling.get(ws.id))
    if (e.state !== 'done') {
      let latched = false
      await serialized(ws, async () => {
        const now = await load(orca, ws)
        const fix = now?.fix
        if (now && fix && fix.terminalId === e.terminalId && !fix.working) {
          await save(orca, ws, { ...now, fix: { ...fix, working: true } })
          latched = true
        }
      })
      // A newer done may have begun while that save was in flight; if the working report itself
      // is newer, it is the latest report and no re-check is due.
      if (latched && latestAgentReports.get(key)?.state === 'done') settle(orca, ws, e.terminalId)
    } else if (review.fix.working) settle(orca, ws, e.terminalId)
  })

  // A reviewer terminal outlives its worker on a restart: close any a dead run left behind.
  void closeRecordedTerminalReviewers(orca).catch((e: unknown) => orca.log(`startup reviewer terminals: ${message(e)}`))

  // No review survives a worker restart: say so in files a dead run left "reviewing".
  void orca.host
    .call('workspace.list')
    .then(async ({ workspaces }) => {
      for (const w of workspaces) {
        const ws = { id: w.id, name: w.name, path: w.path }
        const r = (!w.hostId || w.hostId === 'local') && !running.has(w.id) ? await load(orca, ws).catch((e: unknown) => (orca.log(`review in ${w.name}: ${message(e)}`), null)) : null
        if (r?.state === 'reviewing' || r?.verification?.status === 'running')
          await serialized(ws, async () => {
            const now = await load(orca, ws)
            if (!now || now.round !== r.round || now.startedAt !== r.startedAt) return
            const verification =
              now.verification?.status === 'running'
                ? { ...now.verification, status: 'error' as const, error: 'The verification was interrupted', finishedAt: Date.now() }
                : now.verification
            await save(
              orca,
              ws,
              now.state === 'reviewing'
                ? {
                    ...now,
                    state: 'error',
                    error: 'The review was interrupted: review again',
                    findings: now.findings.map((f) => (f.status === 'fixing' ? { ...f, status: 'open' as const } : f)),
                    ...(verification ? { verification } : {})
                  }
                : { ...now, ...(verification ? { verification } : {}) }
            )
          })
        // The wait for a fixing agent to stay done was in memory too: take it up again, or a fix
        // whose agent finished during the restart stays "fixing" for good.
        if (r?.fix) await recoverFix(orca, ws, r)
      }
    })
    .catch((e: unknown) => orca.log(`startup: ${message(e)}`))
}

/** Orca awaits this before the worker stops: nothing it launched may keep running unsupervised. */
export async function deactivate(): Promise<void> {
  stopping = true
  for (const timer of settling.values()) clearTimeout(timer)
  settling.clear()
  fixTerminals.clear()
  await closeInFlightTerminalReviewers(workerApi)
}
