// The workspace's GitHub pull request or GitLab merge request: found through Orca's own link or the
// forge's CLI, then read and reviewed with `gh` or `glab`. Both are a `PullRequest` to the rest.
import { join } from 'node:path'
import { exec, type RunResult } from './git'
import type { Draft, Thread } from './guide'
import type { PullRequest, ReviewEvent } from './protocol'

/** Orca's own CLI: where Orca says it is, else inside the macOS app the worker runs in, else on PATH. */
const ORCA = process.env.ORCA_CLI_BIN_DIR
  ? join(process.env.ORCA_CLI_BIN_DIR, 'orca')
  : process.platform === 'darwin' && process.execPath.includes('.app/')
    ? `${process.execPath.split('.app/')[0]}.app/Contents/Resources/bin/orca`
    : 'orca'

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const obj = (v: unknown): Record<string, unknown> => (isObj(v) ? v : {})
const parsed = (text: string): Record<string, unknown> => {
  try {
    return obj(JSON.parse(text))
  } catch {
    return {}
  }
}

/** A command's JSON output; null when it is missing, fails or prints something else. */
async function json(cmd: string, args: string[], cwd: string): Promise<Record<string, unknown> | null> {
  const r = await exec.run(cmd, args, { cwd, timeoutMs: 30_000 }).catch(() => null)
  return r?.code === 0 && r.stdout.trim().startsWith('{') ? parsed(r.stdout) : null
}

/** Host, owner, repository and number of a GitHub pull request link; null for anything else. */
const prParts = (url: unknown): string[] | null =>
  typeof url === 'string' ? (/^https:\/\/([\w.-]+)\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/.exec(url)?.slice(1) ?? null) : null
/** Host, project path and number of a GitLab merge request link; null for anything else. */
const mrParts = (url: unknown): string[] | null =>
  typeof url === 'string' ? (/^https:\/\/([\w.-]+)\/([\w.-]+(?:\/[\w.-]+)+)\/-\/merge_requests\/(\d+)$/.exec(url)?.slice(1) ?? null) : null

const worktree = (cwd: string): string[] => ['--worktree', `path:${cwd}`, '--json']

type Found = { pr: PullRequest; threads: Thread[] | null }

function checks(rollup: unknown): PullRequest['checks'] {
  const sum = { passing: 0, failing: 0, pending: 0 }
  for (const c of list(rollup).map(obj)) {
    // A check run has a status and a conclusion; a commit status has only a state.
    const result = String(c.conclusion || c.state || '')
    if ((c.__typename === 'CheckRun' && c.status !== 'COMPLETED') || /^(PENDING|EXPECTED|)$/.test(result)) sum.pending++
    else if (/^(SUCCESS|NEUTRAL|SKIPPED)$/.test(result)) sum.passing++
    else sum.failing++
  }
  return sum
}

const THREADS = `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
    reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { isResolved path line diffSide comments(first: 1) { nodes { author { login } body url } } } }
  } }
}`
const MAX_THREAD_PAGES = 50

async function github(cwd: string, linked?: string): Promise<Found | null> {
  const fields = 'number,title,url,state,isDraft,baseRefName,headRefOid,reviewDecision,statusCheckRollup,author'
  const view = await json('gh', ['pr', 'view', ...(linked ? [linked] : []), '--json', fields], cwd)
  const at = prParts(view?.url)
  if (!view || !at) return null
  const [host, owner, repo, number] = at as [string, string, string, string]
  const state = String(view.state).toLowerCase()
  const pr: PullRequest = {
    number: Number(number),
    title: String(view.title ?? ''),
    url: String(view.url),
    state: state === 'merged' || state === 'closed' ? state : view.isDraft ? 'draft' : 'open',
    author: String(obj(view.author).login ?? ''),
    base: String(view.baseRefName ?? ''),
    headSha: String(view.headRefOid ?? ''),
    decision: (['approved', 'changes_requested', 'review_required'] as const).find((d) => d === String(view.reviewDecision).toLowerCase()) ?? '',
    checks: checks(view.statusCheckRollup),
    mine: false
  }
  const threadPage = (after?: string) =>
    json(
      'gh',
      [
        'api',
        'graphql',
        '--hostname',
        host,
        '-f',
        `query=${THREADS}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `repo=${repo}`,
        '-F',
        `number=${number}`,
        ...(after ? ['-f', `after=${after}`] : [])
      ],
      cwd
    )
  // Every push and review can add threads. A page that cannot be read, or one still left after
  // the safety cap, makes the threads unknown rather than letting a missing one look resolved.
  const threadNodes: unknown[] = []
  let complete = false
  let after = ''
  for (let page = 0; page < MAX_THREAD_PAGES && !complete; page++) {
    const data = obj((await threadPage(after || undefined))?.data)
    const threads = obj(obj(obj(data.repository).pullRequest).reviewThreads)
    const nodes = threads.nodes
    if (!Array.isArray(nodes)) break
    threadNodes.push(...nodes)
    const info = obj(threads.pageInfo)
    if (info.hasNextPage !== true) complete = true
    else if (typeof info.endCursor === 'string' && info.endCursor) after = info.endCursor
    else break
  }
  // The viewer is read on its own: a failed thread query must not make the person's own pull request look like someone else's.
  const viewer = String((await json('gh', ['api', 'user', '--hostname', host], cwd))?.login ?? '')
  pr.mine = viewer !== '' && viewer.toLowerCase() === pr.author.toLowerCase()
  // Without the viewer the person's own threads cannot be told apart: the threads are unknown.
  const nodes = viewer && complete ? threadNodes : undefined
  const threads: Thread[] = []
  for (const t of list(nodes).map(obj)) {
    const first = obj(list(obj(t.comments).nodes)[0])
    const author = String(obj(first.author).login ?? '')
    // The person's own threads are what they posted, from here or from GitHub: not findings for them.
    if (t.isResolved || !first.url || author.toLowerCase() === viewer.toLowerCase()) continue
    // A thread on a removed line names a line of the old file: the finding is then about the file.
    const line = typeof t.line === 'number' && t.diffSide !== 'LEFT' ? t.line : undefined
    threads.push({ url: String(first.url), author, body: String(first.body ?? ''), path: String(t.path ?? ''), line })
  }
  return { pr, threads: Array.isArray(nodes) ? threads : null }
}

const DISCUSSIONS = `query($path: ID!, $iid: String!, $after: String) {
  currentUser { username }
  project(fullPath: $path) { mergeRequest(iid: $iid) {
    approvedBy { nodes { username } }
    discussions(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { resolvable resolved notes(first: 1) { nodes { author { username } body url position { newPath newLine } } } } }
  } }
}`
const REQUEST_CHANGES = `mutation($path: ID!, $iid: String!) { mergeRequestRequestChanges(input: { projectPath: $path, iid: $iid }) { errors } }`

const graphql = (host: string, query: string, path: string, iid: string): string[] =>
  ['api', 'graphql', '--hostname', host, '-f', `query=${query}`, '-f', `path=${path}`, '-f', `iid=${iid}`]

async function gitlab(cwd: string, linked?: string): Promise<Found | null> {
  const named = mrParts(linked)
  // By number and project when Orca linked one, else the merge request of the branch.
  const view = await json('glab', ['mr', 'view', ...(named ? [named[2] as string, '-R', `https://${named[0]}/${named[1]}`] : []), '--output', 'json'], cwd)
  const at = mrParts(view?.web_url)
  if (!view || !at) return null
  const [host, path, iid] = at as [string, string, string]
  const data = obj((await json('glab', graphql(host, DISCUSSIONS, path, iid), cwd))?.data)
  const viewer = String(obj(data.currentUser).username ?? '')
  const mr = obj(obj(data.project).mergeRequest)
  // Every push and label change is a discussion too, so a busy merge request has pages of them.
  // A page that cannot be read leaves the threads unknown, not empty.
  let nodes: unknown[] | null = Array.isArray(obj(mr.discussions).nodes) ? list(obj(mr.discussions).nodes) : null
  let page = obj(obj(mr.discussions).pageInfo)
  for (let n = 1; nodes && page.hasNextPage && n < 10; n++) {
    // No cursor to continue from: the rest cannot be read, so the threads are unknown.
    if (typeof page.endCursor !== 'string' || !page.endCursor) {
      nodes = null
      break
    }
    const more = obj(obj(obj(obj((await json('glab', [...graphql(host, DISCUSSIONS, path, iid), '-f', `after=${page.endCursor}`], cwd))?.data).project).mergeRequest).discussions)
    nodes = Array.isArray(more.nodes) ? [...nodes, ...more.nodes] : null
    page = obj(more.pageInfo)
  }
  // The cap is a safety bound, not completeness: anything left after it is unknown.
  if (nodes && page.hasNextPage) nodes = null
  const refs = obj(view.diff_refs)
  const state = String(view.state)
  const merge = String(view.detailed_merge_status)
  const pipeline = String(obj(view.head_pipeline).status ?? '')
  const pr: PullRequest = {
    number: Number(iid),
    title: String(view.title ?? ''),
    url: String(view.web_url),
    state: state === 'merged' ? 'merged' : state !== 'opened' ? 'closed' : view.draft || view.work_in_progress ? 'draft' : 'open',
    author: String(obj(view.author).username ?? ''),
    base: String(view.target_branch ?? ''),
    headSha: String(view.sha ?? ''),
    decision: merge === 'requested_changes' ? 'changes_requested' : list(obj(mr.approvedBy).nodes).length > 0 ? 'approved' : merge === 'not_approved' ? 'review_required' : '',
    // The pipeline of the head commit stands for the checks: Orca's Checks panel lists its jobs.
    checks: {
      passing: Number(/^(success|skipped)$/.test(pipeline)),
      failing: Number(/^(failed|canceled)$/.test(pipeline)),
      pending: Number(pipeline !== '' && !/^(success|skipped|failed|canceled)$/.test(pipeline))
    },
    // GitLab decides by project settings whether an author may approve: its answer is shown, not guessed.
    mine: false,
    gitlab: { base: String(refs.base_sha ?? ''), start: String(refs.start_sha ?? '') }
  }
  const threads: Thread[] = []
  for (const t of list(nodes).map(obj)) {
    const first = obj(list(obj(t.notes).nodes)[0])
    const author = String(obj(first.author).username ?? '')
    if (!t.resolvable || t.resolved || !first.url || author.toLowerCase() === viewer.toLowerCase()) continue
    // A thread on no line of the diff, or on a removed one, is about the file or the whole change.
    const position = obj(first.position)
    threads.push({ url: String(first.url), author, body: String(first.body ?? ''), path: String(position.newPath ?? ''), line: typeof position.newLine === 'number' ? position.newLine : undefined })
  }
  return { pr, threads: nodes ? threads : null }
}

/**
 * The workspace's pull or merge request and its unresolved threads from other people; null when it
 * has none or the forge's CLI is missing or signed out. `threads` is null when they could not be
 * read, which is not the same as none. `link` tells Orca about one it does not show yet.
 */
export async function loadPr(cwd: string, link = false): Promise<Found | null> {
  // Orca's link first: in a workspace made from someone else's pull request the branch may not name it.
  const shown = obj(obj((await json(ORCA, ['worktree', 'show', ...worktree(cwd)], cwd))?.result).worktree)
  const items = list(shown.linkedItems).map(obj)
  const pull = items.find((i) => i.provider === 'github' && i.type === 'pr' && prParts(i.url))?.url as string | undefined
  const merge = items.find((i) => i.provider === 'gitlab' && i.type === 'mr' && mrParts(i.url))?.url as string | undefined
  // With no link each CLI is asked about the branch: the one whose forge this is not fails at once.
  const found = pull ? await github(cwd, pull) : merge ? await gitlab(cwd, merge) : ((await github(cwd)) ?? (await gitlab(cwd)))
  // Orca's sidebar, Checks panel and review tab show it once the workspace links it. Never one
  // the person unlinked in Orca.
  const suppressed =
    !found?.pr.gitlab && typeof shown.suppressedGitHubPR === 'number' && found?.pr.number === shown.suppressedGitHubPR
  if (found && link && !pull && !merge && !suppressed && (found.pr.state === 'open' || found.pr.state === 'draft'))
    await exec.run(ORCA, ['reference', 'add', found.pr.url, ...worktree(cwd)], { cwd, timeoutMs: 30_000 }).catch(() => null)
  return found
}

/**
 * True only when the forge CLIs positively say this branch has no pull or merge request. Any other
 * failure (offline, signed out, rate limit, unknown message) is "unknown", so callers fail closed.
 */
export async function branchHasNoPr(cwd: string): Promise<boolean> {
  const said = async (cmd: string, args: string[], re: RegExp): Promise<boolean> => {
    const r = await exec.run(cmd, args, { cwd, timeoutMs: 30_000 }).catch(() => null)
    return !!r && r.code !== 0 && re.test(r.stderr)
  }
  // gh on a non-GitHub remote says it has no known host; glab then has to say the branch has no merge request.
  if (await said('gh', ['pr', 'view', '--json', 'number'], /no pull requests? found/i)) return true
  return (
    (await said('gh', ['pr', 'view', '--json', 'number'], /point to a known GitHub host/i)) &&
    (await said('glab', ['mr', 'view', '--output', 'json'], /no (open )?merge requests? (found|available)/i))
  )
}

/** What was sent: the ids of the comments that went on their lines, and what failed after some went. */
export type Sent = { url: string; inline: string[]; error?: string }

/** A comment that could not go on its line, as text under the person's words. */
const listed = (c: Draft['comments'][number]): string => `\`${c.path}:${c.line}\`\n\n${c.body}`
const text = (words: string, rest: readonly Draft['comments'][number][]): string =>
  [words, ...rest.map(listed)].filter(Boolean).join('\n\n')
const why = (r: RunResult): string => {
  const answer = parsed(r.stdout)
  const said = [answer.message, answer.error, ...list(answer.errors)].map((e) => (typeof e === 'string' ? e : String(obj(e).message ?? ''))).filter(Boolean)
  return [r.stderr.trim().split('\n')[0], ...said].filter(Boolean).join(' ') || `exit ${r.code}`
}

async function postGithub(cwd: string, pr: PullRequest, event: ReviewEvent, draft: Draft): Promise<Sent> {
  const [host, owner, repo, number] = prParts(pr.url) as [string, string, string, string]
  const post = (body: string, comments: Draft['comments']): Promise<RunResult> =>
    exec.run('gh', ['api', '--hostname', host, '--method', 'POST', `repos/${owner}/${repo}/pulls/${number}/reviews`, '--input', '-'], {
      cwd,
      // commit_id: comments land on the commit that was reviewed, or GitHub refuses them.
      input: JSON.stringify({ commit_id: pr.headSha, event, ...(body ? { body } : {}), comments: comments.map((c) => ({ path: c.path, line: c.line, side: c.side, body: c.body })) }),
      timeoutMs: 60_000
    })
  let inline = draft.comments
  let r = await post(draft.body, inline)
  // GitHub refuses a line its own diff does not show (another base branch): send the same findings as text.
  if (r.code !== 0 && inline.length > 0 && r.stderr.includes('HTTP 422')) {
    inline = []
    r = await post(text(draft.body, draft.comments), [])
  }
  if (r.code !== 0) throw new Error(`GitHub refused the review: ${why(r)}`)
  return { url: String(parsed(r.stdout).html_url ?? pr.url), inline: inline.map((c) => c.id) }
}

/**
 * GitLab has no single review to send: the approval or the request for changes goes first (when
 * it is refused, nothing was sent), then each comment as its own thread, then the person's words.
 */
async function postGitlab(cwd: string, pr: PullRequest, event: ReviewEvent, draft: Draft): Promise<Sent> {
  const [host, path, iid] = mrParts(pr.url) as [string, string, string]
  const mr = `projects/${encodeURIComponent(path)}/merge_requests/${iid}`
  const failed = (e: unknown): RunResult => ({ code: -1, stdout: '', stderr: e instanceof Error ? e.message : String(e) })
  const post = async (what: string, body: unknown): Promise<RunResult> =>
    exec
      .run('glab', ['api', '--hostname', host, '--method', 'POST', `${mr}/${what}`, '--input', '-', '-H', 'Content-Type: application/json'], { cwd, input: JSON.stringify(body), timeoutMs: 60_000 })
      .catch(failed)
  if (event === 'APPROVE') {
    // sha: GitLab refuses the approval when the merge request moved past what was reviewed.
    const r = await post('approve', { sha: pr.headSha })
    if (r.code !== 0) throw new Error(`GitLab refused the approval: ${why(r)}`)
  }
  if (event === 'REQUEST_CHANGES') {
    const r = await exec.run('glab', graphql(host, REQUEST_CHANGES, path, iid), { cwd, timeoutMs: 60_000 }).catch(failed)
    const answer = parsed(r.stdout)
    const errors = [...list(answer.errors), ...list(obj(obj(answer.data).mergeRequestRequestChanges).errors)]
    if (r.code !== 0 || errors.length > 0 || !obj(answer.data).mergeRequestRequestChanges) throw new Error(`GitLab refused the request for changes: ${why({ ...r, stdout: JSON.stringify({ errors }) })}`)
  }
  const inline: string[] = []
  const rest: Draft['comments'] = []
  for (const c of draft.comments) {
    // An unchanged line is named by both its numbers, an added one by the new number alone.
    const position = { position_type: 'text', base_sha: pr.gitlab?.base, start_sha: pr.gitlab?.start, head_sha: pr.headSha, old_path: c.oldPath ?? c.path, new_path: c.path, new_line: c.line, ...(c.oldLine ? { old_line: c.oldLine } : {}) }
    const r = await post('discussions', { body: c.body, position })
    // A line the merge request's own diff does not show: that comment goes with the words below.
    if (r.code === 0) inline.push(c.id)
    else rest.push(c)
  }
  const words = text(draft.body, rest)
  if (words) {
    const r = await post('notes', { body: words })
    // What went before stays: say so, since a second approval or the same threads would be refused or doubled.
    const went = [event === 'APPROVE' && 'the approval', event === 'REQUEST_CHANGES' && 'the request for changes', inline.length > 0 && `${inline.length} of the comments on lines`].filter(Boolean)
    if (r.code !== 0) return { url: pr.url, inline, error: `GitLab refused the summary comment: ${why(r)}.${went.length > 0 ? ` Already sent: ${went.join(', ')}.` : ''}` }
  }
  return { url: pr.url, inline }
}

/** Sends a review as the signed-in user of the forge. */
export const postReview = (cwd: string, pr: PullRequest, event: ReviewEvent, draft: Draft): Promise<Sent> =>
  pr.gitlab ? postGitlab(cwd, pr, event, draft) : postGithub(cwd, pr, event, draft)

/** Opens a file at a line in Orca's editor; false when Orca's CLI is not there to do it. */
export async function openAt(cwd: string, path: string, line: number): Promise<boolean> {
  const r = await exec.run(ORCA, ['file', 'open', '--path', path, '--line', String(line), '--focus', ...worktree(cwd)], { cwd, timeoutMs: 15_000 }).catch(() => null)
  return r?.code === 0
}
