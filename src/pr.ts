// The workspace's pull request: found through Orca's own link or `gh`, read and reviewed with `gh`.
// shortcut: GitHub only; add `glab` calls here when merge requests are wanted.
import { join } from 'node:path'
import { exec } from './git'
import type { Thread } from './guide'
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

/** A command's JSON output; null when it is missing, fails or prints something else. */
async function json(cmd: string, args: string[], cwd: string): Promise<Record<string, unknown> | null> {
  const r = await exec.run(cmd, args, { cwd, timeoutMs: 30_000 }).catch(() => null)
  if (r?.code !== 0) return null
  try {
    return obj(JSON.parse(r.stdout))
  } catch {
    return null
  }
}

/** Host, owner, repository and number of a pull request link; null for anything else. */
const parts = (url: unknown): string[] | null =>
  typeof url === 'string' ? (/^https:\/\/([\w.-]+)\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/.exec(url)?.slice(1) ?? null) : null

const worktree = (cwd: string): string[] => ['--worktree', `path:${cwd}`, '--json']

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

const THREADS = `query($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
    reviewThreads(first: 100) { nodes { isResolved path line diffSide comments(first: 1) { nodes { author { login } body url } } } }
  } }
}`

/**
 * The workspace's pull request and its unresolved threads from other people; null when it has
 * none, the repository is not on GitHub, or `gh` is missing or signed out. `threads` is null when
 * they could not be read, which is not the same as none. `link` tells Orca about a pull request it
 * does not show yet.
 */
export async function loadPr(cwd: string, link = false): Promise<{ pr: PullRequest; threads: Thread[] | null } | null> {
  // Orca's link first: in a workspace made from someone else's pull request the branch may not name it.
  const shown = obj(obj((await json(ORCA, ['worktree', 'show', ...worktree(cwd)], cwd))?.result).worktree)
  const linked = list(shown.linkedItems)
    .map(obj)
    .find((i) => i.provider === 'github' && i.type === 'pr' && parts(i.url))?.url as string | undefined
  const fields = 'number,title,url,state,isDraft,baseRefName,headRefOid,reviewDecision,statusCheckRollup,author'
  const view = await json('gh', ['pr', 'view', ...(linked ? [linked] : []), '--json', fields], cwd)
  const at = parts(view?.url)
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
  // shortcut: the first 100 threads; page when a pull request has more.
  const data = obj(
    (await json('gh', ['api', 'graphql', '--hostname', host, '-f', `query=${THREADS}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${number}`], cwd))?.data
  )
  const viewer = String(obj(data.viewer).login ?? '')
  pr.mine = viewer !== '' && viewer === pr.author
  const nodes = obj(obj(obj(data.repository).pullRequest).reviewThreads).nodes
  const threads: Thread[] = []
  for (const t of list(nodes).map(obj)) {
    const first = obj(list(obj(t.comments).nodes)[0])
    const author = String(obj(first.author).login ?? '')
    // The person's own threads are what they posted, from here or from GitHub: not findings for them.
    if (t.isResolved || !first.url || author === viewer) continue
    // A thread on a removed line names a line of the old file: the finding is then about the file.
    const line = typeof t.line === 'number' && t.diffSide !== 'LEFT' ? t.line : undefined
    threads.push({ url: String(first.url), author, body: String(first.body ?? ''), path: String(t.path ?? ''), line })
  }
  // Orca's sidebar, Checks panel and pull request tab show a pull request once the workspace links
  // it. Never one the person unlinked in Orca.
  if (link && !linked && !shown.suppressedGitHubPR && (pr.state === 'open' || pr.state === 'draft'))
    await exec.run(ORCA, ['reference', 'add', pr.url, ...worktree(cwd)], { cwd, timeoutMs: 30_000 }).catch(() => null)
  return { pr, threads: Array.isArray(nodes) ? threads : null }
}

export type Draft = { body: string; comments: { path: string; line: number; side: 'RIGHT'; body: string }[] }

/** Submits a review as the signed-in GitHub user and resolves with its link. */
export async function postReview(cwd: string, pr: PullRequest, event: ReviewEvent, draft: Draft): Promise<string> {
  const [host, owner, repo, number] = parts(pr.url) as [string, string, string, string]
  const r = await exec.run('gh', ['api', '--hostname', host, '--method', 'POST', `repos/${owner}/${repo}/pulls/${number}/reviews`, '--input', '-'], {
    cwd,
    // commit_id: comments land on the commit that was reviewed, or GitHub refuses them.
    input: JSON.stringify({ commit_id: pr.headSha, event, ...(draft.body ? { body: draft.body } : {}), comments: draft.comments }),
    timeoutMs: 60_000
  })
  let answer: Record<string, unknown> = {}
  try {
    answer = obj(JSON.parse(r.stdout))
  } catch {
    // An error page, not JSON: the message below says what gh printed.
  }
  if (r.code !== 0) {
    const why = list(answer.errors).map((e) => (typeof e === 'string' ? e : String(obj(e).message ?? ''))).filter(Boolean)
    throw new Error(`GitHub refused the review: ${[r.stderr.trim().split('\n')[0], ...why].filter(Boolean).join(' ') || `exit ${r.code}`}`)
  }
  return String(answer.html_url ?? pr.url)
}

/** Opens a file at a line in Orca's editor; false when Orca's CLI is not there to do it. */
export async function openAt(cwd: string, path: string, line: number): Promise<boolean> {
  const r = await exec.run(ORCA, ['file', 'open', '--path', path, '--line', String(line), '--focus', ...worktree(cwd)], { cwd, timeoutMs: 15_000 }).catch(() => null)
  return r?.code === 0
}
