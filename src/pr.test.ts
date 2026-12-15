import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { exec } from './git'
import { loadPr, postReview } from './pr'
import type { PullRequest } from './protocol'

const dir = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'review-loop-pr-')))
const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' })
const NONE = { code: 1, stdout: '', stderr: 'none' }

const ghView = (author = 'bob') => ({
  number: 7,
  title: 'Feature',
  url: 'https://github.com/acme/api/pull/7',
  state: 'OPEN',
  isDraft: false,
  baseRefName: 'main',
  headRefOid: 'h',
  reviewDecision: '',
  author: { login: author },
  statusCheckRollup: []
})

const ghThread = (id: number) => ({
  isResolved: false,
  path: 'a.ts',
  line: 2,
  diffSide: 'RIGHT',
  comments: { nodes: [{ author: { login: 'bob' }, body: `Thread ${id}`, url: `https://github.com/acme/api/pull/7#discussion_r${id}` }] }
})

const ghPage = (ids: number[], hasNextPage: boolean, endCursor = '') => ({
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          pageInfo: { hasNextPage, endCursor },
          nodes: ids.map(ghThread)
        }
      }
    }
  }
})

test('GitHub review threads are paginated instead of truncated at the first page', async () => {
  const realRun = exec.run
  const graphs: string[][] = []
  exec.run = async (cmd, args) => {
    if (cmd.endsWith('orca')) return ok({ result: { worktree: { linkedItems: [] } } })
    if (cmd !== 'gh') return NONE
    if (args[0] === 'pr') return ok(ghView())
    if (args[1] === 'user') return ok({ login: 'octocat' })
    if (args[1] === 'graphql') {
      graphs.push(args)
      return args.some((arg) => arg.startsWith('after=')) ? ok(ghPage([2], false)) : ok(ghPage([1], true, 'cursor-1'))
    }
    return NONE
  }
  try {
    const found = await loadPr(dir())
    assert.deepEqual(found?.threads?.map((t) => t.url), [
      'https://github.com/acme/api/pull/7#discussion_r1',
      'https://github.com/acme/api/pull/7#discussion_r2'
    ])
    assert.equal(graphs.length, 2)
    assert.ok(graphs[1]?.some((arg) => arg === 'after=cursor-1'))
  } finally {
    exec.run = realRun
  }
})

test('GitHub authorship is compared case-insensitively', async () => {
  const realRun = exec.run
  exec.run = async (cmd, args) => {
    if (cmd.endsWith('orca')) return ok({ result: { worktree: { linkedItems: [] } } })
    if (cmd !== 'gh') return NONE
    if (args[0] === 'pr') return ok(ghView('OctoCat'))
    if (args[1] === 'user') return ok({ login: 'octocat' })
    if (args[1] === 'graphql') return ok(ghPage([], false))
    return NONE
  }
  try {
    const found = await loadPr(dir())
    assert.equal(found?.pr.mine, true)
  } finally {
    exec.run = realRun
  }
})

const glView = {
  title: 'Feature',
  web_url: 'https://gitlab.example.com/acme/api/-/merge_requests/9',
  state: 'opened',
  author: { username: 'bob' },
  target_branch: 'main',
  sha: 'h',
  draft: false,
  work_in_progress: false,
  detailed_merge_status: 'not_approved',
  head_pipeline: {},
  diff_refs: { base_sha: 'b', start_sha: 's' }
}

const glDiscussion = (id: number) => ({
  resolvable: true,
  resolved: false,
  notes: {
    nodes: [
      {
        author: { username: 'alice' },
        body: `Discussion ${id}`,
        url: `https://gitlab.example.com/acme/api/-/merge_requests/9#note_${id}`,
        position: { newPath: 'a.ts', newLine: 2 }
      }
    ]
  }
})

const glPage = (id: number, hasNextPage: boolean) => ({
  data: {
    currentUser: { username: 'me' },
    project: {
      mergeRequest: {
        approvedBy: { nodes: [] },
        discussions: {
          pageInfo: { hasNextPage, endCursor: `cursor-${id}` },
          nodes: [glDiscussion(id)]
        }
      }
    }
  }
})

test('GitLab discussions left after the pagination safety cap are unknown, not complete', async () => {
  const realRun = exec.run
  exec.run = async (cmd, args) => {
    if (cmd.endsWith('orca')) return ok({ result: { worktree: { linkedItems: [] } } })
    if (cmd !== 'glab') return NONE
    if (args[0] === 'mr') return ok(glView)
    if (args[0] === 'api') {
      const after = args.find((arg) => arg.startsWith('after='))
      const page = after ? Number(after.replace('after=cursor-', '')) + 1 : 1
      return ok(glPage(page, true))
    }
    return NONE
  }
  try {
    const found = await loadPr(dir())
    assert.equal(found?.threads, null)
  } finally {
    exec.run = realRun
  }
})

test('a suppressed GitHub pull request does not suppress linking a GitLab merge request', async () => {
  const realRun = exec.run
  const references: string[][] = []
  exec.run = async (cmd, args) => {
    if (cmd.endsWith('orca')) {
      if (args[0] === 'reference') {
        references.push(args)
        return ok({ result: {} })
      }
      return ok({ result: { worktree: { linkedItems: [], suppressedGitHubPR: 7 } } })
    }
    if (cmd !== 'glab') return NONE
    if (args[0] === 'mr') return ok(glView)
    if (args[0] === 'api') return ok(glPage(1, false))
    return NONE
  }
  try {
    const found = await loadPr(dir(), true)
    assert.equal(found?.pr.number, 9)
    assert.equal(references.length, 1)
    assert.equal(references[0]?.[1], 'add')
    assert.equal(references[0]?.[2], glView.web_url)
  } finally {
    exec.run = realRun
  }
})

test('a suppressed pull request number suppresses only that same GitHub pull request', async () => {
  const realRun = exec.run
  const references: string[][] = []
  const url = 'https://github.com/acme/api/pull/8'
  exec.run = async (cmd, args) => {
    if (cmd.endsWith('orca')) {
      if (args[0] === 'reference') {
        references.push(args)
        return ok({ result: {} })
      }
      return ok({ result: { worktree: { linkedItems: [], suppressedGitHubPR: 7 } } })
    }
    if (cmd !== 'gh') return NONE
    if (args[0] === 'pr') return ok({ ...ghView(), number: 8, url })
    if (args[1] === 'user') return ok({ login: 'octocat' })
    if (args[1] === 'graphql') return ok(ghPage([], false))
    return NONE
  }
  try {
    const found = await loadPr(dir(), true)
    assert.equal(found?.pr.number, 8)
    assert.equal(references.length, 1)
    assert.equal(references[0]?.[2], url)
  } finally {
    exec.run = realRun
  }
})

test('a transport rejection while posting a GitLab review preserves partial-send accounting', async () => {
  const realRun = exec.run
  let discussions = 0
  exec.run = async (cmd, args) => {
    if (cmd !== 'glab') return NONE
    if (args.some((arg) => arg.endsWith('/discussions'))) {
      discussions++
      if (discussions === 1) return ok({ id: 'discussion-1' })
      throw new Error('socket vanished')
    }
    if (args.some((arg) => arg.endsWith('/notes'))) throw new Error('notes socket vanished')
    return NONE
  }
  const pr: PullRequest = {
    number: 9,
    title: 'Feature',
    url: glView.web_url,
    state: 'open',
    author: 'bob',
    base: 'main',
    headSha: 'h',
    decision: '',
    checks: { passing: 0, failing: 0, pending: 0 },
    mine: false,
    gitlab: { base: 'b', start: 's' }
  }
  try {
    const sent = await postReview(dir(), pr, 'COMMENT', {
      body: '',
      comments: [
        { id: 'F1', path: 'a.ts', line: 2, side: 'RIGHT', body: 'first' },
        { id: 'F2', path: 'a.ts', line: 3, side: 'RIGHT', body: 'second' }
      ]
    })
    assert.deepEqual(sent.inline, ['F1'])
    assert.match(sent.error ?? '', /refused the summary comment/)
    assert.match(sent.error ?? '', /Already sent: 1 of the comments on lines/)
  } finally {
    exec.run = realRun
  }
})

test('GitHub review threads left after the page cap are unknown, not complete', async () => {
  const realRun = exec.run
  let pages = 0
  exec.run = async (cmd, args) => {
    if (cmd.endsWith('orca')) return ok({ result: { worktree: { linkedItems: [] } } })
    if (cmd !== 'gh') return NONE
    if (args[0] === 'pr') return ok(ghView())
    if (args[1] === 'user') return ok({ login: 'octocat' })
    if (args[1] === 'graphql') return pages++, ok(ghPage([pages], true, `cursor-${pages}`))
    return NONE
  }
  try {
    const found = await loadPr(dir())
    assert.equal(found?.threads, null)
    assert.ok(pages >= 50)
  } finally {
    exec.run = realRun
  }
})

test('a GitLab page with no end cursor makes the threads unknown instead of sending after=undefined', async () => {
  const realRun = exec.run
  const sent: string[][] = []
  exec.run = async (cmd, args) => {
    if (cmd.endsWith('orca')) return ok({ result: { worktree: { linkedItems: [] } } })
    if (cmd !== 'glab') return NONE
    if (args[0] === 'mr') return ok(glView)
    if (args[0] === 'api') {
      sent.push(args)
      const page = glPage(1, true)
      delete (page.data.project.mergeRequest.discussions.pageInfo as { endCursor?: string }).endCursor
      return ok(page)
    }
    return NONE
  }
  try {
    const found = await loadPr(dir())
    assert.equal(found?.threads, null)
    assert.equal(sent.length, 1)
  } finally {
    exec.run = realRun
  }
})

test('GitLab authorship is compared case-insensitively', async () => {
  const realRun = exec.run
  exec.run = async (cmd, args) => {
    if (cmd.endsWith('orca')) return ok({ result: { worktree: { linkedItems: [] } } })
    if (cmd !== 'glab') return NONE
    if (args[0] === 'mr') return ok(glView)
    if (args[0] === 'api') {
      const page = glPage(1, false)
      page.data.currentUser.username = 'ALICE'
      return ok(page)
    }
    return NONE
  }
  try {
    const found = await loadPr(dir())
    assert.deepEqual(found?.threads, [])
    assert.equal(found?.pr.mine, false)
  } finally {
    exec.run = realRun
  }
})

test('a GitLab merge request is mine when the signed-in user wrote it', async () => {
  const realRun = exec.run
  exec.run = async (cmd, args) => {
    if (cmd.endsWith('orca')) return ok({ result: { worktree: { linkedItems: [] } } })
    if (cmd !== 'glab') return NONE
    if (args[0] === 'mr') return ok(glView)
    if (args[0] === 'api') {
      const page = glPage(1, false)
      page.data.currentUser.username = 'BOB'
      return ok(page)
    }
    return NONE
  }
  try {
    assert.equal((await loadPr(dir()))?.pr.mine, true)
  } finally {
    exec.run = realRun
  }
})
