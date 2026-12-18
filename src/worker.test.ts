// The whole loop against a real git repository in a temp folder; only the reviewer agent is faked.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue } from 'orca/host'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { hmacSha256 } from '../editor/hmac'
import { exec } from './git'
import { coverageGaps } from './guide'
import { canonicalJson } from './integrity'
import { REVIEW_FILE, type PanelState, type Review } from './protocol'
import { TERMINAL_REVIEWER_PROMPT, TERMINAL_REVIEWER_REPLY, terminalTiming } from './terminal-reviewer'
import * as main from './worker'

// The restricted-mode probe is cached once per process and reviews here fake claude at the
// process level without answering --help, so prime it as a current Claude before any test runs.
// A test that ever needs the refusal path must call resetClaudeProbe and fake --help itself.
{
  const realRun = exec.run
  exec.run = async (cmd, args, options) =>
    cmd === 'claude' && args?.[0] === '--help' ? { code: 0, stdout: '  --restricted  Restricted mode', stderr: '' } : realRun(cmd, args, options)
  const { claudeSupportsRestricted } = await import('./reviewer')
  await claudeSupportsRestricted()
  exec.run = realRun
}

/** What `gh` and Orca's CLI answer where a test fakes no pull request: the tests never reach the network or the running Orca. */
const NONE = { code: 1, stdout: '', stderr: 'none' }
/** gh saying the branch has no pull request, as opposed to failing to ask. */
const NO_PR = { code: 1, stdout: '', stderr: 'no pull requests found for branch "feature"' }

function repo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review-loop-')))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'test')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1\n')
  git('add', '.')
  git('commit', '-qm', 'base')
  git('checkout', '-qb', 'feature')
  writeFileSync(join(dir, 'a.ts'), 'export const a = 2\n')
  // Never added: the review must still include it.
  writeFileSync(join(dir, 'b.ts'), 'export const b = 1 / 0\n')
  return dir
}

test('reviews the diff, sends a finding to an agent, and re-checks when the agent is done', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const replies = [
    {
      summary: 'Changes a and adds b.',
      groups: [{ title: 'New constant', explanation: 'Adds b.', hunks: ['h2'] }],
      findings: [{ severity: 'bug', title: 'Divides by zero', detail: 'b is Infinity', file: 'b.ts', line: 1 }]
    },
    { summary: 'Fixed.', groups: [], findings: [], previous: [{ id: 'F1', status: 'fixed', note: 'no division' }] }
  ]
  const prompts: string[] = []
  let reviewerArgs: string[] = []
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd === 'git') return realRun(cmd, args, options)
    if (cmd !== 'pi') return NONE
    prompts.push(options?.input ?? '')
    reviewerArgs = args
    return { code: 0, stdout: JSON.stringify(replies.shift()), stderr: '' }
  }
  const launchEvent = { agent: 'claude', workspaceId: 'w1', workspaceKind: 'worktree' as const, command: 'claude', env: {} }
  let duringLaunch: ReturnType<Awaited<ReturnType<typeof mountWorker>>['hooks']['fire']> | undefined
  let duringOtherWorkspace: ReturnType<Awaited<ReturnType<typeof mountWorker>>['hooks']['fire']> | undefined
  let hooked: Awaited<ReturnType<typeof mountWorker>> | undefined
  const host = mockHost({
    settings: { model: 'opus', fixModel: 'sonnet', reviewerAgent: 'pi' },
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }],
        truncated: false
      },
      // Orca runs the launch hook while the launch is in flight.
      'agent.launch': () => {
        duringLaunch = hooked?.hooks.fire('agent.launch.before', launchEvent)
        duringOtherWorkspace = hooked?.hooks.fire('agent.launch.before', { ...launchEvent, workspaceId: 'w2' })
        return { terminalId: 't1' }
      },
      'agents.list': { agents: [{ terminalId: 't1', title: null, agent: 'claude', state: 'done', stateStartedAt: 0 }] },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  const settleMs = main.timing.settleMs
  try {
    const worker = (hooked = await mountWorker(main, { host }))

    // Two presses at once start one reviewer.
    await Promise.all([worker.request('review.run', {}), worker.request('review.run', {})])
    // The diff is on disk and the tab open before the reviewer answers.
    assert.equal(host.callsOf('editor.open').length, 2)
    assert.deepEqual(read().files.map((f) => [f.path, f.status]), [['a.ts', 'modified'], ['b.ts', 'added']])
    await main.settled()
    let review = read()
    assert.equal(review.state, 'ready')
    // No pull request: the review is what it was before pull requests were read.
    assert.equal(review.pr, undefined)
    assert.deepEqual(review.groups.map((g) => g.hunks), [['h2'], ['h1']])
    assert.deepEqual(review.findings.map((f) => [f.id, f.line, f.status]), [['F1', 1, 'open']])
    // What the panel gets must survive JSON as is: Orca refuses an answer with an undefined in it.
    const state = await worker.request('review.state')
    assert.deepEqual(state, JSON.parse(JSON.stringify(state)))
    assert.equal(state.review?.findings.length, 1)
    // The review folder stays out of git status.
    assert.equal(execFileSync('git', ['status', '--porcelain', '.orca'], { cwd: dir }).toString(), '')

    assert.equal(prompts.length, 1)

    // Two presses at once start one fixing agent.
    const fixes = await Promise.allSettled([worker.request('review.fix', {}), worker.request('review.fix', {})])
    assert.deepEqual(fixes.map((f) => f.status).sort(), ['fulfilled', 'rejected'])
    const launch = host.calls.find((c) => c.method === 'agent.launch')?.params as { prompt: string; agent: string }
    assert.equal(launch.agent, 'claude')
    // The fixing agent got the plugin's model, and a launch that is not the plugin's gets nothing.
    assert.deepEqual(await duringLaunch, {
      kind: 'continue',
      event: { ...launchEvent, env: { ANTHROPIC_MODEL: 'sonnet' } }
    })
    assert.deepEqual(await duringOtherWorkspace, { kind: 'continue', event: { ...launchEvent, workspaceId: 'w2' } })
    // The reviewer keeps its own model.
    assert.equal(reviewerArgs[reviewerArgs.indexOf('--model') + 1], 'opus')
    assert.ok(reviewerArgs.includes('--no-mcp'))
    const other = await worker.hooks.fire('agent.launch.before', launchEvent)
    assert.deepEqual(other, { kind: 'continue', event: launchEvent })
    assert.match(launch.prompt, /F1 \[bug\] b\.ts:1: Divides by zero/)
    assert.equal(read().findings[0]?.status, 'fixing')

    const status = { workspaceId: 'x', workspaceListId: 'w1', paneKey: 'p', terminalId: 't1', receivedAt: 1 }
    // Idle before it ever worked: not the end of the fix.
    await worker.emit('agent.status.changed', { ...status, state: 'done' })
    assert.equal(read().state, 'ready')
    // Orca reports done for an instant between an agent's steps: no re-check until it stays done.
    main.timing.settleMs = 40
    const pause = () => new Promise((resolve) => setTimeout(resolve, 100))
    await worker.emit('agent.status.changed', { ...status, state: 'working' })
    await worker.emit('agent.status.changed', { ...status, state: 'done' })
    await worker.emit('agent.status.changed', { ...status, state: 'working' })
    await pause()
    assert.equal(prompts.length, 1)
    writeFileSync(join(dir, 'b.ts'), 'export const b = 1\n')
    await worker.emit('agent.status.changed', { ...status, state: 'done' })
    await pause()
    await main.settled()
    review = read()
    assert.deepEqual([review.state, review.round, review.fix], ['ready', 2, undefined])
    assert.deepEqual(review.findings.map((f) => [f.id, f.status, f.note]), [['F1', 'fixed', 'no division']])
    assert.match(prompts[1] ?? '', /<previous_findings-[0-9a-f]{16}>[\s\S]*"F1"/)
    // One round by default: nothing is left open, and no second agent starts.
    assert.equal(host.callsOf('agent.launch').length, 1)
    // The re-check after a fix is narrowed to what changed; "Review again" reads the whole change.
    assert.equal(prompts[1]?.includes('This is a re-check'), true)
    await worker.request('review.run', {})
    await main.settled()
    assert.equal(prompts[2]?.includes('This is a re-check'), false)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    main.timing.settleMs = settleMs
    exec.run = realRun
  }
})

test('a malformed reviewer answer becomes a review error instead of remaining in flight', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const realRun = exec.run
  exec.run = async (cmd, args, options) =>
    cmd === 'git'
      ? realRun(cmd, args, options)
      : cmd !== 'claude'
        ? NONE
        : { code: 0, stdout: JSON.stringify({ type: 'result', result: 'not review JSON' }), stderr: '' }
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    assert.equal(read().state, 'error')
    assert.match(read().error ?? '', /did not answer with JSON/)
    await worker.deactivate()
  } finally {
    exec.run = realRun
  }
})

/** Reviews a change too big for one prompt with a faked claude that answers each part from its prompt; `fail` names a file whose part fails. */
async function reviewInParts(fail?: string): Promise<{ review: Review; prompts: string[]; panel: PanelState }> {
  const dir = repo()
  // Three new files of about 100K characters each in the prompt: no two fit in one.
  for (const n of [1, 2, 3])
    writeFileSync(join(dir, `big${n}.ts`), Array.from({ length: 1000 }, (_, i) => `export const v${i} = '${'x'.repeat(80)}'\n`).join(''))
  const prompts: string[] = []
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd === 'git') return realRun(cmd, args, options)
    if (cmd !== 'claude') return NONE
    const prompt = options?.input ?? ''
    prompts.push(prompt)
    if (fail && prompt.includes(` ${fail}\n`)) return { code: 1, stdout: '', stderr: 'reviewer crashed' }
    const shown = [...prompt.matchAll(/^### (h\d+) (\S+)$/gm)]
    const reply = prompt.includes('<review_parts-')
      ? { summary: 'Overall.' }
      : {
          summary: `Part with ${shown.map((m) => m[2]).join(', ')}.`,
          risk: { level: prompt.includes(' big3.ts\n') ? 'high' : 'low', explanation: 'e' },
          groups: [{ title: 'Part', explanation: '', hunks: shown.map((m) => m[1]) }],
          // Every part reports the same problem once, and one of its own.
          findings: [
            { severity: 'warning', title: 'Shared problem', detail: 'd', file: 'a.ts', line: 1 },
            ...shown.map((m) => ({ severity: 'bug', title: `Problem in ${m[2]}`, detail: 'd', file: m[2], line: 1 }))
          ]
        }
    return { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify(reply) }), stderr: '' }
  }
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    const panel = await worker.request('review.state')
    await worker.deactivate()
    return { review: JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review, prompts, panel }
  } finally {
    exec.run = realRun
  }
}

test('a diff too big for one prompt is reviewed in parts and merged into one review', async () => {
  const { review, prompts } = await reviewInParts()
  assert.equal(review.state, 'ready')
  // Three parts and one overall summary.
  assert.equal(prompts.length, 4)
  assert.equal(prompts.filter((p) => p.includes('reviewed in 3 parts')).length, 3)
  assert.equal(review.summary, 'Overall.')
  assert.equal(review.risk?.level, 'high')
  assert.deepEqual(review.findings.map((f) => f.title).sort(), ['Problem in a.ts', 'Problem in b.ts', 'Problem in big1.ts', 'Problem in big2.ts', 'Problem in big3.ts', 'Shared problem'])
  assert.equal(new Set(review.findings.map((f) => f.id)).size, review.findings.length)
  assert.deepEqual([review.coverage?.promptHunks, review.coverage?.deferredHunks, review.coverage?.failedHunks], [5, 0, undefined])
  assert.ok(!review.groups.some((g) => g.title === 'Other changes'))
})

test('a failed part leaves its hunks unreviewed and the rest of the review stands', async () => {
  const { review, prompts, panel } = await reviewInParts('big2.ts')
  assert.equal(review.state, 'ready')
  assert.equal(prompts.length, 4)
  assert.ok(!review.findings.some((f) => f.file === 'big2.ts'))
  assert.equal(review.coverage?.failedHunks, 1)
  assert.deepEqual(coverageGaps(review.coverage), ['1 hunk was not reviewed: reviewer call failed'])
  assert.deepEqual(review.groups.at(-1)?.hunks.length, 1)
  // The saved review, with its new coverage field, passes the integrity check the panel reads through.
  assert.equal(panel.review?.coverage?.failedHunks, 1)
})

test('concurrent dismissals are both remembered', async () => {
  const dir = repo()
  const reply = {
    summary: 's',
    groups: [],
    findings: [
      { severity: 'bug', title: 'first mistake', detail: 'd', file: 'b.ts', line: 1 },
      { severity: 'warning', title: 'second mistake', detail: 'd', file: 'b.ts', line: 1 }
    ]
  }
  const realRun = exec.run
  exec.run = async (cmd, args, options) =>
    cmd === 'git'
      ? realRun(cmd, args, options)
      : cmd !== 'claude'
        ? NONE
        : { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify(reply) }), stderr: '' }
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    await Promise.all([
      worker.request('review.setStatus', { workspaceId: 'w1', id: 'F1', status: 'dismissed' }),
      worker.request('review.setStatus', { workspaceId: 'w1', id: 'F2', status: 'dismissed' })
    ])
    const remembered = Object.values(host.data().storage).flat().filter((m): m is Record<string, unknown> => typeof m === 'object' && m !== null)
    assert.deepEqual(remembered.map((m) => m.title).sort(), ['first mistake', 'second mistake'])
    await worker.deactivate()
  } finally {
    exec.run = realRun
  }
})

test('a re-check that finds the change reverted converges to a clean review', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const reply = { summary: 's', groups: [], findings: [{ severity: 'bug', title: 't', detail: 'd', file: 'b.ts', line: 1 }] }
  let asked = 0
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd === 'git') return realRun(cmd, args, options)
    if (cmd !== 'claude') return NONE
    asked++
    return { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify(reply) }), stderr: '' }
  }
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }],
        truncated: false
      },
      'agent.launch': { terminalId: 't1' },
      'agents.list': { agents: [] },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  const settleMs = main.timing.settleMs
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    await worker.request('review.fix', {})
    // The agent reverts everything: the re-check has no diff left, so it converges instead of erroring.
    execFileSync('git', ['checkout', '-q', 'a.ts'], { cwd: dir })
    rmSync(join(dir, 'b.ts'))
    main.timing.settleMs = 40
    const status = { workspaceId: 'x', workspaceListId: 'w1', paneKey: 'p', terminalId: 't1', receivedAt: 1 }
    await worker.emit('agent.status.changed', { ...status, state: 'working' })
    await worker.emit('agent.status.changed', { ...status, state: 'done' })
    await new Promise((resolve) => setTimeout(resolve, 100))
    await main.settled()
    const review = read()
    assert.deepEqual([review.state, review.fix, review.findings, review.files, review.groups], ['ready', undefined, [], [], []])
    assert.match(review.summary, /diff is now empty/)
    // No reviewer call: there was nothing left to ask about.
    assert.equal(asked, 1)
    await worker.deactivate()
  } finally {
    main.timing.settleMs = settleMs
    exec.run = realRun
  }
})

test('the first review of a branch with no changes reports none', async () => {
  const dir = repo()
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('checkout', '-qf', 'main')
  git('clean', '-fdq')
  const realRun = exec.run
  exec.run = async (cmd, args, options) => (cmd === 'git' ? realRun(cmd, args, options) : cmd === 'gh' ? NO_PR : NONE)
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'main', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'main', hostId: 'local' }], truncated: false },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await assert.rejects(worker.request('review.run', {}), /No changes against/)
    assert.equal(existsSync(join(dir, REVIEW_FILE)), false)
    assert.equal(host.callsOf('editor.open').length, 0)
    await worker.deactivate()
  } finally {
    exec.run = realRun
  }
})

test('a fix whose agent finished while the worker was down is re-checked on start', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const replies = [
    { summary: 's', groups: [], findings: [{ severity: 'bug', title: 't', detail: 'd', file: 'b.ts', line: 1 }] },
    { summary: 's', groups: [], findings: [], previous: [{ id: 'F1', status: 'fixed' }] }
  ]
  const realRun = exec.run
  exec.run = async (cmd, args, options) =>
    cmd === 'git'
      ? realRun(cmd, args, options)
      : cmd !== 'claude'
      ? NONE
      : { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify(replies.shift()) }), stderr: '' }
  const storage = {}
  const host = (persisted: Record<string, JsonValue> = {}) =>
    mockHost({
      storage: persisted,
      results: {
        'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
        'workspace.list': {
          workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }],
          truncated: false
        },
        'agent.launch': { terminalId: 't1' },
        'agents.list': { agents: [{ terminalId: 't1', title: null, agent: 'claude', state: 'done', stateStartedAt: 0 }] },
        'editor.open': { opened: true },
        'statusBar.update': { ok: true },
        'notifications.show': { delivered: true }
      }
    })
  const settleMs = main.timing.settleMs
  try {
    main.timing.settleMs = 40
    const firstHost = host()
    const first = await mountWorker(main, { host: firstHost })
    await first.request('review.run', {})
    await main.settled()
    await first.request('review.fix', {})
    const status = { workspaceId: 'x', workspaceListId: 'w1', paneKey: 'p', terminalId: 't1', receivedAt: 1 }
    await first.emit('agent.status.changed', { ...status, state: 'working' })
    // The worker stops here, as it does when the plugin reloads: no "done" ever reaches it.
    await first.deactivate()
    assert.equal(read().fix?.working, true)

    const second = await mountWorker(main, { host: host(firstHost.data().storage as Record<string, JsonValue>) })
    await new Promise((resolve) => setTimeout(resolve, 150))
    await main.settled()
    const review = read()
    assert.deepEqual([review.state, review.fix, review.findings[0]?.status], ['ready', undefined, 'fixed'])
    await second.deactivate()
  } finally {
    main.timing.settleMs = settleMs
    exec.run = realRun
  }
})

test('a workspace on another host is refused', async () => {
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [{ id: 'w2', kind: 'worktree', name: 'remote', path: '/srv/x', branch: 'main', hostId: 'ssh:box' }],
        truncated: false
      }
    }
  })
  const worker = await mountWorker(main, { host })
  await assert.rejects(worker.request('review.run', { workspaceId: 'w2' }), /this computer only/)
  await worker.deactivate()
})

test('reviews a pull request: its base and threads, own comments, and a review sent with findings on their lines', async () => {
  const dir = repo()
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim()
  // Committed: findings go on their lines only when the workspace is exactly what was pushed.
  git('add', '.')
  git('commit', '-qm', 'change')
  const head = git('rev-parse', 'HEAD')
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const url = 'https://github.com/acme/api/pull/7'
  const thread = (login: string, id: number) => ({
    isResolved: false,
    path: 'a.ts',
    line: 1,
    comments: { nodes: [{ author: { login }, body: `From ${login}`, url: `${url}#discussion_r${id}` }] }
  })
  let author = 'bob'
  let refuseLines = false
  let offline = false
  const posts: Record<string, unknown>[] = []
  const orcaCalls: string[][] = []
  const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' })
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd === 'git') return realRun(cmd, args, options)
    if (cmd === 'claude')
      return ok({ type: 'result', result: JSON.stringify({ summary: 's', groups: [], findings: [{ severity: 'bug', title: 'Divides by zero', detail: 'Infinity', file: 'b.ts', line: 1 }] }) })
    if (cmd.endsWith('orca')) {
      orcaCalls.push(args)
      // Orca has no link yet, so the pull request is found from the branch.
      return ok({ result: { worktree: { linkedItems: [] } } })
    }
    if (args[0] === 'pr')
      return ok({ number: 7, title: 'Feature', url, state: 'OPEN', isDraft: false, baseRefName: 'main', headRefOid: head, reviewDecision: 'REVIEW_REQUIRED', author: { login: author }, statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'StatusContext', state: 'SUCCESS' }] })
    if (args[1] === 'user') return ok({ login: 'me' })
    if (args[1] === 'graphql' && offline) return NONE
    if (args[1] === 'graphql')
      return ok({ data: { repository: { pullRequest: { reviewThreads: { nodes: [thread('bob', 1), thread('me', 2), { ...thread('eve', 3), isResolved: true }] } } } } })
    posts.push({ args, ...(JSON.parse(options?.input ?? '{}') as object) })
    const lines = (posts.at(-1)?.comments as unknown[]).length > 0
    return refuseLines && lines ? { code: 1, stdout: '{"message":"Unprocessable Entity"}', stderr: 'gh: Unprocessable Entity (HTTP 422)' } : ok({ html_url: `${url}#pullrequestreview-1` })
  }
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    let review = read()
    // origin/main is not here (as with a fork): the usual base is used instead.
    assert.deepEqual([review.base, review.pr?.number, review.pr?.mine, review.pr?.decision], ['main', 7, false, 'review_required'])
    assert.deepEqual(review.pr?.checks, { passing: 1, failing: 1, pending: 0 })
    // Orca is told about the pull request, so its own sidebar and Checks panel show it.
    assert.deepEqual(orcaCalls.find((c) => c[0] === 'reference'), ['reference', 'add', url, '--worktree', `path:${dir}`, '--json'])
    // Bob's unresolved thread is a finding; the person's own thread and a resolved one are not.
    assert.deepEqual(review.findings.map((f) => [f.id, f.source, f.title]), [['F1', 'pr', 'From bob'], ['F2', undefined, 'Divides by zero']])

    // Threads that could not be read are not threads that were resolved: Bob's stays open,
    // on a refresh and on a new review. The link in Orca was made once, when the review started.
    offline = true
    await worker.request('review.refresh', { workspaceId: 'w1' })
    await worker.request('review.run', {})
    await main.settled()
    offline = false
    review = read()
    assert.deepEqual(review.findings.map((f) => [f.id, f.status]), [['F1', 'open'], ['F2', 'open']])
    assert.equal(orcaCalls.filter((c) => c[0] === 'reference').length, 2)

    const { id } = await worker.request('review.comment', { workspaceId: 'w1', hunkId: 'h1', line: 1, text: 'Why 2?' })
    assert.equal(id, 'F3')
    await assert.rejects(worker.request('review.comment', { workspaceId: 'w1', hunkId: 'h1', line: 50, text: 'x' }), /line the diff shows/)

    // A finding opens its file at its line through Orca's CLI.
    const opened = host.callsOf('editor.open').length
    await worker.request('review.openFile', { workspaceId: 'w1', path: 'b.ts', line: 1 })
    assert.equal(host.callsOf('editor.open').length, opened)
    assert.deepEqual(orcaCalls.at(-1)?.slice(0, 6), ['file', 'open', '--path', 'b.ts', '--line', '1'])

    // The thread from the pull request is named too: it is never sent back.
    const sent = await worker.request('review.submit', { workspaceId: 'w1', event: 'APPROVE', body: 'Close.', ids: ['F1', 'F2', 'F3'] })
    assert.deepEqual(sent, { url: `${url}#pullrequestreview-1`, inline: 2 })
    assert.deepEqual(posts[0], {
      args: ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/acme/api/pulls/7/reviews', '--input', '-'],
      commit_id: head,
      event: 'APPROVE',
      body: 'Close.',
      comments: [
        { path: 'b.ts', line: 1, side: 'RIGHT', body: '**Bug: Divides by zero**\n\nInfinity' },
        { path: 'a.ts', line: 1, side: 'RIGHT', body: 'Why 2?' }
      ]
    })
    review = read()
    assert.deepEqual(review.findings.map((f) => !!f.posted), [false, true, true])
    // Sent once: a second review has nothing left to carry.
    await assert.rejects(worker.request('review.submit', { workspaceId: 'w1', event: 'COMMENT', body: '', ids: ['F2', 'F3'] }), /Write a comment or choose a finding/)
    assert.equal(posts.length, 1)

    // GitHub refuses a line its own diff does not show: the same comment goes as text.
    refuseLines = true
    await worker.request('review.comment', { workspaceId: 'w1', hunkId: 'h1', line: 1, text: 'And this?' })
    const flat = await worker.request('review.submit', { workspaceId: 'w1', event: 'COMMENT', body: '', ids: ['F4'] })
    assert.equal(flat.inline, 0)
    assert.deepEqual([posts.length, posts[2]?.comments, posts[2]?.body], [3, [], '`a.ts:1`\n\nAnd this?'])

    // The person's own pull request: GitHub takes no approval from them.
    author = 'me'
    await assert.rejects(worker.request('review.submit', { workspaceId: 'w1', event: 'APPROVE', body: 'ok', ids: [] }), /only comments on your own/)
    assert.equal(posts.length, 3)
    // What the panel gets still survives JSON as is.
    const state = await worker.request('review.state')
    assert.deepEqual(state, JSON.parse(JSON.stringify(state)))
    assert.equal(state.review?.pr?.mine, true)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    exec.run = realRun
  }
})

test('threads created while a review is running are merged and survive its answer', async () => {
  const dir = repo()
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim()
  git('add', '.')
  git('commit', '-qm', 'change')
  const head = git('rev-parse', 'HEAD')
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const url = 'https://github.com/acme/api/pull/7'
  let threads: unknown[] = []
  let finishReview!: () => void
  const gate = new Promise<void>((resolve) => {
    finishReview = resolve
  })
  const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' })
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd === 'git') return realRun(cmd, args, options)
    if (cmd === 'pi') {
      await gate
      return ok({ summary: 's', groups: [], findings: [] })
    }
    if (cmd.endsWith('orca')) return ok({ result: { worktree: { linkedItems: [] } } })
    if (args[0] === 'pr')
      return ok({ number: 7, title: 'Feature', url, state: 'OPEN', isDraft: false, baseRefName: 'main', headRefOid: head, reviewDecision: '', author: { login: 'bob' }, statusCheckRollup: [] })
    if (args[1] === 'user') return ok({ login: 'me' })
    if (args[1] === 'graphql') return ok({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } } })
    return NONE
  }
  const host = mockHost({
    settings: { reviewerAgent: 'pi' },
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  let worker: Awaited<ReturnType<typeof mountWorker>> | undefined
  try {
    worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    assert.equal(read().state, 'reviewing')
    threads = [
      {
        isResolved: false,
        path: 'a.ts',
        line: 1,
        comments: { nodes: [{ author: { login: 'alice' }, body: 'From alice', url: `${url}#discussion_r1` }] }
      }
    ]
    await worker.request('review.refresh', { workspaceId: 'w1' })
    assert.deepEqual(read().findings.map((f) => [f.title, f.source]), [['From alice', 'pr']])
    finishReview()
    await main.settled()
    assert.equal(read().state, 'ready')
    assert.deepEqual(read().findings.map((f) => [f.title, f.source, f.status]), [['From alice', 'pr', 'open']])
    assert.deepEqual(worker.refusals, [])
  } finally {
    finishReview()
    await main.settled()
    await worker?.deactivate().catch(() => undefined)
    exec.run = realRun
  }
})

test('reviews a GitLab merge request: threads, approval first, each finding as its own thread', async () => {
  const dir = repo()
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim()
  git('add', '.')
  git('commit', '-qm', 'change')
  const head = git('rev-parse', 'HEAD')
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const url = 'https://gitlab.com/acme/platform/api/-/merge_requests/9'
  const note = (username: string, id: number, position: unknown) => ({ resolvable: true, resolved: false, notes: { nodes: [{ author: { username }, body: `From ${username}`, url: `${url}#note_${id}`, position }] } })
  const calls: { args: string[]; body?: Record<string, unknown> }[] = []
  let refuse = ''
  const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' })
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd === 'git') return realRun(cmd, args, options)
    if (cmd === 'claude')
      return ok({ type: 'result', result: JSON.stringify({ summary: 's', groups: [], findings: [{ severity: 'bug', title: 'Divides by zero', detail: 'Infinity', file: 'b.ts', line: 1 }] }) })
    // Orca already links the merge request: it is read by that link and not linked again.
    if (cmd.endsWith('orca')) return calls.push({ args }), ok({ result: { worktree: { linkedItems: [{ provider: 'gitlab', type: 'mr', number: 9, url }] } } })
    assert.equal(cmd, 'glab')
    if (args[0] === 'mr')
      return calls.push({ args }), ok({ iid: 9, title: 'Feature', web_url: url, state: 'opened', draft: false, target_branch: 'main', sha: head, diff_refs: { base_sha: 'base', start_sha: 'start', head_sha: head }, detailed_merge_status: 'not_approved', author: { username: 'bob' }, head_pipeline: { status: 'failed' } })
    const query = args.find((a) => a.startsWith('query=')) ?? ''
    if (query.startsWith('query=mutation')) return calls.push({ args: ['request-changes', ...args.filter((x) => /^(path|iid)=/.test(x))] }), ok(refuse === 'changes' ? { data: { mergeRequestRequestChanges: { errors: ['Not allowed'] } } } : { data: { mergeRequestRequestChanges: { errors: [] } } })
    // Two pages of discussions: Carol's thread is on the second.
    if (query) {
      const second = args.includes('after=c1')
      const nodes = second ? [note('carol', 2, null), note('me', 3, null)] : [note('alice', 1, { newPath: 'a.ts', newLine: 1 }), { ...note('dan', 4, null), resolved: true }, { ...note('bot', 5, null), resolvable: false }]
      return ok({ data: { currentUser: { username: 'me' }, project: { mergeRequest: { approvedBy: { nodes: [] }, discussions: { pageInfo: { hasNextPage: !second, endCursor: 'c1' }, nodes } } } } })
    }
    const body = JSON.parse(options?.input ?? '{}') as Record<string, unknown>
    calls.push({ args: args.slice(4, 6), body })
    // The merge request's own diff does not show b.ts line 1 (another base): GitLab refuses that thread.
    if (refuse === 'notes' && args[5]?.endsWith('/notes')) return { code: 1, stdout: '{"message":"403 Forbidden"}', stderr: 'glab: 403' }
    return String((body.position as { new_path?: string } | undefined)?.new_path) === 'b.ts' ? { code: 1, stdout: '{"message":"400 Bad request - Note {:line_code=>[\\"can\'t be blank\\"]}"}', stderr: 'glab: 400' } : ok({ id: 1 })
  }
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    const review = read()
    assert.deepEqual(calls.find((c) => c.args[0] === 'mr')?.args, ['mr', 'view', '9', '-R', 'https://gitlab.com/acme/platform/api', '--output', 'json'])
    assert.equal(calls.some((c) => c.args[0] === 'reference'), false)
    assert.deepEqual([review.pr?.number, review.pr?.state, review.pr?.decision, review.pr?.gitlab], [9, 'open', 'review_required', { base: 'base', start: 'start' }])
    // The pipeline of the head commit stands for the checks.
    assert.deepEqual(review.pr?.checks, { passing: 0, failing: 1, pending: 0 })
    // Unresolved threads from other people, one of them on no line; not the person's own, a resolved one or a plain comment.
    assert.deepEqual(review.findings.map((f) => [f.id, f.author, f.file, f.line]), [['F1', 'alice', 'a.ts', 1], ['F2', 'carol', '', undefined], ['F3', undefined, 'b.ts', 1]])

    await worker.request('review.comment', { workspaceId: 'w1', hunkId: 'h1', line: 1, text: 'Why 2?' })
    calls.length = 0
    const sent = await worker.request('review.submit', { workspaceId: 'w1', event: 'APPROVE', body: 'Looks good.', ids: ['F3', 'F4'] })
    assert.deepEqual(sent, { url, inline: 1 })
    const position = { position_type: 'text', base_sha: 'base', start_sha: 'start', head_sha: head, old_path: 'a.ts', new_path: 'a.ts', new_line: 1 }
    // The approval goes first and names the reviewed commit; the thread GitLab refused goes with the words.
    assert.deepEqual(calls.filter((c) => c.body), [
      { args: ['POST', 'projects/acme%2Fplatform%2Fapi/merge_requests/9/approve'], body: { sha: head } },
      { args: ['POST', 'projects/acme%2Fplatform%2Fapi/merge_requests/9/discussions'], body: { body: '**Bug: Divides by zero**\n\nInfinity', position: { ...position, old_path: 'b.ts', new_path: 'b.ts' } } },
      { args: ['POST', 'projects/acme%2Fplatform%2Fapi/merge_requests/9/discussions'], body: { body: 'Why 2?', position } },
      { args: ['POST', 'projects/acme%2Fplatform%2Fapi/merge_requests/9/notes'], body: { body: 'Looks good.\n\n`b.ts:1`\n\n**Bug: Divides by zero**\n\nInfinity' } }
    ])
    assert.deepEqual(read().findings.map((f) => !!f.posted), [false, false, true, true])

    // A request for changes GitLab refuses sends nothing.
    await worker.request('review.comment', { workspaceId: 'w1', hunkId: 'h1', line: 1, text: 'One more' })
    calls.length = 0
    refuse = 'changes'
    await assert.rejects(worker.request('review.submit', { workspaceId: 'w1', event: 'REQUEST_CHANGES', body: '', ids: ['F5'] }), /refused the request for changes: .*Not allowed/)
    assert.equal(calls.some((c) => c.body), false)
    refuse = ''
    await worker.request('review.submit', { workspaceId: 'w1', event: 'REQUEST_CHANGES', body: '', ids: ['F5'] })
    assert.deepEqual(calls.filter((c) => c.args[0] === 'request-changes').at(-1)?.args, ['request-changes', 'path=acme/platform/api', 'iid=9'])
    assert.deepEqual(calls.filter((c) => c.body).map((c) => c.body?.body), ['One more'])

    // The summary is refused after a thread went: the error says what was sent, and only that is marked sent.
    await worker.request('review.comment', { workspaceId: 'w1', hunkId: 'h1', line: 1, text: 'On a line' })
    await worker.request('review.comment', { workspaceId: 'w1', hunkId: 'h2', line: 1, text: 'Refused on its line' })
    refuse = 'notes'
    await assert.rejects(
      worker.request('review.submit', { workspaceId: 'w1', event: 'APPROVE', body: 'Fine.', ids: ['F6', 'F7'] }),
      /refused the summary comment: .*403 Forbidden\. Already sent: the approval, 1 of the comments on lines\./
    )
    assert.deepEqual(read().findings.filter((f) => f.id === 'F6' || f.id === 'F7').map((f) => !!f.posted), [true, false])
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    exec.run = realRun
  }
})

test('runs objective verification and remembers dismissals across manual reviews', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const prompts: string[] = []
  let reviews = 0
  let verifications = 0
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd === 'git') return realRun(cmd, args, options)
    if (cmd === '/bin/sh' && args[1] === 'npm test') {
      verifications++
      return { code: 0, stdout: '12 tests passed', stderr: '' }
    }
    if (cmd === 'gh') return NO_PR
    if (cmd !== 'claude') return NONE
    prompts.push(options?.input ?? '')
    const first = reviews++ === 0
    const reply = first
      ? { summary: 'Adds b.', groups: [], findings: [{ severity: 'bug', title: 'Divides by zero', detail: 'Infinity', file: 'b.ts', line: 1 }] }
      : { summary: 'Updated.', groups: [], findings: [] }
    return { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify(reply) }), stderr: '' }
  }
  let settingValues: Record<string, unknown> = { verifyCommand: 'npm test' }
  const host = mockHost({
    results: {
      'settings.get': () => ({ settings: settingValues }),
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  const until = async (ok: () => boolean): Promise<void> => {
    for (let n = 0; n < 100 && !ok(); n++) await new Promise((resolve) => setTimeout(resolve, 5))
  }
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    await until(() => read().verification?.status === 'passed')
    assert.deepEqual([read().verification?.status, read().verification?.exitCode, verifications], ['passed', 0, 1])
    assert.equal(read().verification?.output, '12 tests passed')
    assert.deepEqual([read().coverage?.hunks, read().coverage?.promptHunks, read().coverage?.modelGroupedHunks], [2, 2, 0])

    await worker.request('review.setStatus', { workspaceId: 'w1', id: 'F1', status: 'dismissed' })
    const remembered = Object.values(host.data().storage).flat().filter((m): m is Record<string, unknown> => typeof m === 'object' && m !== null)
    assert.equal(remembered.some((m) => m.title === 'Divides by zero'), true)

    // With no global command, later reviews simply have no objective proof configured.
    settingValues = {}
    writeFileSync(join(dir, 'b.ts'), 'export const b = 2\n')
    await worker.request('review.run', {})
    await main.settled()
    await until(() => read().round === 2)
    assert.match(prompts[1] ?? '', /<dismissed_patterns-[0-9a-f]{16}>[\s\S]*Divides by zero/)
    assert.equal(read().verification, undefined)

    assert.equal(read().state, 'ready')
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    exec.run = realRun
  }
})


test('a verification waits for the still-running one of the same workspace', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  let reviews = 0
  let verifications = 0
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => (release = resolve))
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd === 'git') return realRun(cmd, args, options)
    if (cmd === '/bin/sh' && args[1] === 'npm test') {
      verifications++
      // Only the first run blocks: the second must not start while it is still going.
      if (verifications === 1) await gate
      return { code: 0, stdout: 'ok', stderr: '' }
    }
    if (cmd === 'gh') return NO_PR
    if (cmd !== 'claude') return NONE
    const reply = reviews++ === 0 ? { summary: 'Adds b.', groups: [], findings: [] } : { summary: 'Updated.', groups: [], findings: [] }
    return { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify(reply) }), stderr: '' }
  }
  const host = mockHost({
    results: {
      'settings.get': () => ({ settings: { verifyCommand: 'npm test' } }),
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  const until = async (ok: () => boolean): Promise<void> => {
    for (let n = 0; n < 200 && !ok(); n++) await new Promise((resolve) => setTimeout(resolve, 5))
  }
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await until(() => verifications === 1 && read().state === 'ready')
    // The first verification is still blocked; a second review starts its own run.
    writeFileSync(join(dir, 'b.ts'), 'export const b = 2\n')
    await worker.request('review.run', {})
    await until(() => read().round === 2 && read().state === 'ready')
    assert.deepEqual([verifications, read().verification?.round, read().verification?.status], [1, 2, 'running'])
    release()
    await until(() => read().verification?.status === 'passed')
    assert.deepEqual([verifications, read().verification?.round, read().verification?.status], [2, 2, 'passed'])
    await worker.deactivate()
  } finally {
    release()
    exec.run = realRun
  }
})

test('does not run the verify command for someone else pull request', async () => {
  const dir = repo()
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim()
  git('add', '.')
  git('commit', '-qm', 'change')
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' })
  let verifications = 0
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd === 'git') return realRun(cmd, args, options)
    if (cmd === '/bin/sh') return verifications++, ok({})
    if (cmd.endsWith('orca')) return ok({ result: { worktree: { linkedItems: [] } } })
    if (args[0] === 'pr')
      return ok({ number: 7, title: 'Feature', url: 'https://github.com/acme/api/pull/7', state: 'OPEN', isDraft: false, baseRefName: 'main', headRefOid: git('rev-parse', 'HEAD'), reviewDecision: '', author: { login: 'mallory' }, statusCheckRollup: [] })
    if (args[1] === 'user') return ok({ login: 'me' })
    if (args[1] === 'graphql') return ok({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } })
    if (cmd === 'claude') return ok({ type: 'result', result: JSON.stringify({ summary: 'Adds b.', groups: [], findings: [] }) })
    return NONE
  }
  const host = mockHost({
    settings: { verifyCommand: 'npm test' },
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': wsList(dir),
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  } as Parameters<typeof mockHost>[0])
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    assert.equal(read().state, 'ready')
    assert.equal(read().verification, undefined)
    assert.equal(verifications, 0)
    await worker.deactivate()
  } finally {
    exec.run = realRun
  }
})

test('after a restart fixing findings of an interrupted review go back to open', async () => {
  let storage: Record<string, JsonValue> = {}
  let dir = ''
  await withReview({}, async (ctx) => {
    ctx.resign((r) => {
      r.state = 'reviewing'
      r.findings = [{ ...(r.findings as Record<string, unknown>[])[0], status: 'fixing' }]
    })
    storage = ctx.host.data().storage as Record<string, JsonValue>
    dir = ctx.dir
  })
  const host = mockHost({
    storage,
    results: { 'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] }, 'workspace.list': wsList(dir), 'editor.open': { opened: true }, 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } }
  } as Parameters<typeof mockHost>[0])
  const worker = await mountWorker(main, { host })
  await new Promise((r) => setTimeout(r, 100))
  await main.settled()
  const review = JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  assert.equal(review.state, 'error')
  assert.deepEqual(review.findings.map((f) => f.status), ['open'])
  await worker.deactivate()
})

test('runs any Orca agent through the explicit terminal reviewer backend', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const realRun = exec.run
  exec.run = async (cmd, args, options) => (cmd === 'git' ? realRun(cmd, args, options) : cmd === 'gh' ? NO_PR : NONE)
  const timing = { ...terminalTiming }
  terminalTiming.pollMs = 0
  terminalTiming.stableMs = 0
  const reply = {
    summary: 'Adds b.',
    groups: [{ title: 'New file', explanation: 'Adds b.', hunks: ['h2'] }],
    findings: [{ severity: 'bug', title: 'Divides by zero', detail: 'Infinity', file: 'b.ts', line: 1 }]
  }
  const host = mockHost({
    settings: { reviewerAgent: 'terminal:codex' },
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'agent.launch': (params: { agent: string; prompt?: string }) => {
        if (params.agent === 'codex') writeFileSync(join(dir, TERMINAL_REVIEWER_REPLY), JSON.stringify(reply))
        return { terminalId: 't-review' }
      },
      'agents.list': { agents: [{ terminalId: 't-review', title: null, agent: 'codex', state: 'done', stateStartedAt: 0 }] },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    assert.equal(read().state, 'ready')
    assert.equal(read().summary, 'Adds b.')
    assert.deepEqual(read().findings.map((f) => [f.file, f.line]), [['b.ts', 1]])
    const launches = host.callsOf('agent.launch') as { agent: string; prompt: string }[]
    assert.equal(launches.length, 1)
    assert.equal(launches[0]?.agent, 'codex')
    assert.ok((launches[0]?.prompt.length ?? 4097) < 4096)
    assert.match(launches[0]?.prompt ?? '', /only file you may create or overwrite/)
    assert.equal(/<diff-[0-9a-f]{16}>/.test(launches[0]?.prompt ?? ''), false)
    assert.match(readFileSync(join(dir, TERMINAL_REVIEWER_PROMPT), 'utf8'), /<diff-[0-9a-f]{16}>/)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    Object.assign(terminalTiming, timing)
    exec.run = realRun
  }
})

test('a fixing agent already done at launch is re-checked instead of wedging the workspace', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const replies = [
    { summary: 's', groups: [], findings: [{ severity: 'bug', title: 't', detail: 'd', file: 'b.ts', line: 1 }] },
    { summary: 's', groups: [], findings: [], previous: [{ id: 'F1', status: 'fixed' }] }
  ]
  const realRun = exec.run
  exec.run = async (cmd, args, options) =>
    cmd === 'git'
      ? realRun(cmd, args, options)
      : cmd !== 'claude'
        ? NONE
        : { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify(replies.shift()) }), stderr: '' }
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'agent.launch': { terminalId: 't1' },
      // The launch exited before the post-launch status catch-up ever saw it work.
      'agents.list': { agents: [{ terminalId: 't1', title: null, agent: 'claude', state: 'done', stateStartedAt: 0 }] },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  const settleMs = main.timing.settleMs
  main.timing.settleMs = 20
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    await worker.request('review.fix', {})
    await new Promise((resolve) => setTimeout(resolve, 100))
    await main.settled()
    const review = read()
    assert.deepEqual([review.state, review.round, review.fix, review.findings[0]?.status], ['ready', 2, undefined, 'fixed'])
    await worker.deactivate()
  } finally {
    main.timing.settleMs = settleMs
    exec.run = realRun
  }
})

test('a slow fix launch cannot overwrite a dismissal saved while the launch was pending', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const reply = {
    summary: 's',
    groups: [],
    findings: [
      { severity: 'bug', title: 'bug', detail: 'd', file: 'b.ts', line: 1 },
      { severity: 'info', title: 'note', detail: 'd', file: 'a.ts', line: 1 }
    ]
  }
  const realRun = exec.run
  exec.run = async (cmd, args, options) =>
    cmd === 'git'
      ? realRun(cmd, args, options)
      : cmd !== 'claude'
        ? NONE
        : { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify(reply) }), stderr: '' }
  let releaseLaunch = (): void => undefined
  const launchGate = new Promise<void>((resolve) => (releaseLaunch = resolve))
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'agent.launch': () => launchGate.then(() => ({ terminalId: 't1' })),
      'agents.list': { agents: [{ terminalId: 't1', title: null, agent: 'claude', state: 'working', stateStartedAt: 0 }] },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    assert.deepEqual(read().findings.map((f) => [f.id, f.severity]), [['F1', 'bug'], ['F2', 'info']])
    const fixing = worker.request('review.fix', { workspaceId: 'w1' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const dismissed = worker.request('review.setStatus', { workspaceId: 'w1', id: 'F2', status: 'dismissed' })
    releaseLaunch()
    await Promise.all([fixing, dismissed])
    assert.equal(read().findings.find((f) => f.id === 'F2')?.status, 'dismissed')
    await worker.deactivate()
  } finally {
    exec.run = realRun
  }
})

test('a review cannot be submitted while a re-review is still running', async () => {
  const dir = repo()
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim()
  const head = git('rev-parse', 'HEAD')
  const url = 'https://github.com/acme/api/pull/7'
  const posts: unknown[] = []
  let releaseReviewer = (): void => undefined
  const reviewerGate = new Promise<void>((resolve) => (releaseReviewer = resolve))
  const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' })
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd === 'git') return realRun(cmd, args, options)
    if (cmd === 'claude') {
      await reviewerGate
      return ok({ type: 'result', result: JSON.stringify({ summary: 's', groups: [], findings: [] }) })
    }
    if (cmd.endsWith('orca')) return ok({ result: { worktree: { linkedItems: [] } } })
    if (args[0] === 'pr') return ok({ number: 7, title: 'Feature', url, state: 'OPEN', isDraft: false, baseRefName: 'main', headRefOid: head, reviewDecision: '', author: { login: 'bob' }, statusCheckRollup: [] })
    if (args[1] === 'user') return ok({ login: 'me' })
    if (args[1] === 'graphql') return ok({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } })
    posts.push(args)
    return ok({ html_url: url })
  }
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await assert.rejects(
      worker.request('review.submit', { workspaceId: 'w1', event: 'COMMENT', body: 'Still useful?', ids: [] }),
      /Wait for the review to finish/
    )
    assert.equal(posts.length, 0)
    releaseReviewer()
    await main.settled()
    await worker.deactivate()
  } finally {
    releaseReviewer()
    exec.run = realRun
  }
})

test('a tampered review file is not trusted', async () => {
  const dir = repo()
  const reply = { summary: 'honest summary', groups: [], findings: [] }
  const realRun = exec.run
  exec.run = async (cmd, args, options) =>
    cmd === 'git'
      ? realRun(cmd, args, options)
      : cmd !== 'claude'
        ? NONE
        : { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify(reply) }), stderr: '' }
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    assert.equal((await worker.request('review.state')).review?.summary, 'honest summary')
    const file = join(dir, REVIEW_FILE)
    const forged = JSON.parse(readFileSync(file, 'utf8')) as Review
    forged.summary = 'forged summary'
    writeFileSync(file, `${JSON.stringify(forged)}\n`)
    assert.match((await worker.request('review.state')).review?.reviewRejected ?? '', /integrity check/)
    await worker.deactivate()
  } finally {
    exec.run = realRun
  }
})

test('cancelling a fix clears its bookkeeping, reopens its findings and closes the agent terminal', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const reply = { summary: 's', groups: [], findings: [{ severity: 'bug', title: 't', detail: 'd', file: 'b.ts', line: 1 }] }
  const realRun = exec.run
  exec.run = async (cmd, args, options) =>
    cmd === 'git'
      ? realRun(cmd, args, options)
      : cmd !== 'claude'
        ? NONE
        : { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify(reply) }), stderr: '' }
  const closed: string[] = []
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'agent.launch': { terminalId: 't1' },
      'agents.list': { agents: [{ terminalId: 't1', title: null, agent: 'claude', state: 'working', stateStartedAt: 0 }] },
      'terminal.close': (input: { terminalId: string }) => {
        closed.push(input.terminalId)
        return { closed: true }
      },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    await worker.request('review.fix', {})
    assert.equal(read().fix?.terminalId, 't1')
    await worker.request('review.cancelFix', { workspaceId: 'w1' })
    const review = read()
    assert.equal(review.fix, undefined)
    assert.equal(review.findings[0]?.status, 'open')
    assert.deepEqual(closed, ['t1'])
    await worker.deactivate()
  } finally {
    exec.run = realRun
  }
})


test('a done reported before the working latch still re-checks a fast-finishing fix', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const replies = [
    { summary: 's', groups: [], findings: [{ severity: 'bug', title: 't', detail: 'd', file: 'b.ts', line: 1 }] },
    { summary: 's', groups: [], findings: [], previous: [{ id: 'F1', status: 'fixed' }] }
  ]
  const prompts: string[] = []
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd === 'git') return realRun(cmd, args, options)
    if (cmd !== 'claude') return NONE
    prompts.push(options?.input ?? '')
    return { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify(replies.shift()) }), stderr: '' }
  }
  let releaseLaunch = (): void => undefined
  const launchGate = new Promise<void>((resolve) => (releaseLaunch = resolve))
  let agentState: 'working' | 'done' = 'working'
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }],
        truncated: false
      },
      'agent.launch': async () => {
        await launchGate
        return { terminalId: 't1' }
      },
      'agents.list': () => ({ agents: [{ terminalId: 't1', title: null, agent: 'claude', state: agentState, stateStartedAt: 0 }] }),
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  const settleMs = main.timing.settleMs
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    main.timing.settleMs = 40
    const fixing = worker.request('review.fix', { workspaceId: 'w1' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Orca can report the terminal done before the launch answer and before fix.working is saved.
    const emitted = worker.emit('agent.status.changed', {
      workspaceId: 'x',
      workspaceListId: 'w1',
      paneKey: 'p',
      terminalId: 't1',
      receivedAt: 1,
      state: 'done'
    })
    releaseLaunch()
    await fixing
    await emitted
    assert.equal(read().fix?.working, true)
    agentState = 'done'
    await new Promise((resolve) => setTimeout(resolve, 120))
    await main.settled()
    assert.equal(prompts.length, 2)
    assert.equal(read().fix, undefined)
    assert.equal(read().findings[0]?.status, 'fixed')
    await worker.deactivate()
  } finally {
    releaseLaunch()
    main.timing.settleMs = settleMs
    exec.run = realRun
  }
})

test('fails a terminal review as soon as its terminal closes, without waiting for the timeout', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const realRun = exec.run
  exec.run = async (cmd, args, options) => (cmd === 'git' ? realRun(cmd, args, options) : cmd === 'gh' ? NO_PR : NONE)
  const timing = { ...terminalTiming }
  Object.assign(terminalTiming, { pollMs: 0, stableMs: 0, timeoutMs: 60_000 })
  let polls = 0
  let launched = false
  const host = mockHost({
    settings: { reviewerAgent: 'terminal:codex' },
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'agent.launch': { terminalId: 't-review' },
      // Listed while working, then gone: the person closed the terminal.
      'agents.list': () => ({ agents: ++polls < 3 ? [{ terminalId: 't-review', title: null, agent: 'codex', state: 'working', stateStartedAt: 0 }] : [] }),
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    assert.equal(read().state, 'error')
    assert.match(read().error ?? '', /terminal closed/)
    await worker.deactivate()
  } finally {
    Object.assign(terminalTiming, timing)
    exec.run = realRun
  }
})

test('refuses a terminal reviewer on a pull request someone else opened', async () => {
  const dir = repo()
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim()
  git('add', '.')
  git('commit', '-qm', 'change')
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' })
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd === 'git') return realRun(cmd, args, options)
    if (cmd.endsWith('orca')) return ok({ result: { worktree: { linkedItems: [] } } })
    if (args[0] === 'pr')
      return ok({ number: 7, title: 'Feature', url: 'https://github.com/acme/api/pull/7', state: 'OPEN', isDraft: false, baseRefName: 'main', headRefOid: git('rev-parse', 'HEAD'), reviewDecision: 'REVIEW_REQUIRED', author: { login: 'mallory' }, statusCheckRollup: [] })
    if (args[1] === 'user') return ok({ login: 'me' })
    if (args[1] === 'graphql') return ok({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } })
    return NONE
  }
  const host = mockHost({
    settings: { reviewerAgent: 'terminal:codex' },
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'agent.launch': { terminalId: 't-review' },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    assert.equal(read().pr?.mine, false)
    assert.equal(read().state, 'error')
    assert.match(read().error ?? '', /not read-only.*mallory/)
    assert.equal(host.callsOf('agent.launch').length, 0)
    await worker.deactivate()
  } finally {
    exec.run = realRun
  }
})

/** A terminal reviewer run on `feature`; `gh` answers `gh`, and the agent list comes from `agents`. */
async function terminalRun(gh: typeof NONE, agents: (dir: string, poll: number) => unknown[]): Promise<Review> {
  const dir = repo()
  const realRun = exec.run
  exec.run = async (cmd, args, options) => (cmd === 'git' ? realRun(cmd, args, options) : cmd === 'gh' ? gh : NONE)
  const timing = { ...terminalTiming }
  Object.assign(terminalTiming, { pollMs: 0, stableMs: 0, timeoutMs: 60_000 })
  let polls = 0
  let launched = false
  const host = mockHost({
    settings: { reviewerAgent: 'terminal:codex' },
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'agent.launch': () => ((launched = true), { terminalId: 't-review' }),
      // The launch lists terminals once before starting; only polls after it count.
      'agents.list': () => ({ agents: launched ? agents(dir, ++polls) : [] }),
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    const review = JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
    await worker.deactivate()
    return review
  } finally {
    Object.assign(terminalTiming, timing)
    exec.run = realRun
  }
}

test('keeps a reply the terminal wrote before it closed', async () => {
  const review = await terminalRun(NO_PR, (dir, poll) => {
    if (poll === 2) writeFileSync(join(dir, TERMINAL_REVIEWER_REPLY), JSON.stringify({ summary: 'Adds b.', groups: [], findings: [] }))
    return poll < 2 ? [{ terminalId: 't-review', title: null, agent: 'codex', state: 'working', stateStartedAt: 0 }] : []
  })
  assert.equal(review.state, 'ready')
})

test('refuses the terminal reviewer when the pull request lookup failed', async () => {
  const review = await terminalRun(NONE, () => [])
  assert.equal(review.state, 'error')
  assert.match(review.error ?? '', /could not be looked up/)
})

const KEY = 'review-file-key:w1'
const wsList = (dir: string) => ({ workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false })
const REPLY = { summary: 's', groups: [], findings: [{ severity: 'bug', title: 't', detail: 'd', file: 'b.ts', line: 1 }] }

/** Runs `body` with the reviewer faked and a host whose extra results the test supplies. */
async function withReview(
  extra: Record<string, unknown>,
  body: (ctx: { dir: string; host: ReturnType<typeof mockHost>; worker: Awaited<ReturnType<typeof mountWorker>>; read: () => Review; resign: (change: (r: Record<string, unknown>) => void) => void }) => Promise<void>,
  options: { run?: boolean; storage?: Record<string, JsonValue> } = {}
): Promise<void> {
  const dir = repo()
  const realRun = exec.run
  exec.run = async (cmd, args, o) =>
    cmd === 'git' ? realRun(cmd, args, o) : cmd !== 'claude' ? NONE : { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify(REPLY) }), stderr: '' }
  const host = mockHost({
    ...(options.storage ? { storage: options.storage } : {}),
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': wsList(dir),
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
      ...extra
    }
  } as Parameters<typeof mockHost>[0])
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  let snapshot = ''
  const resign = (change: (r: Record<string, unknown>) => void): void => {
    // Every change starts from the review as saved first, so one test's edits do not pile up.
    snapshot ||= readFileSync(join(dir, REVIEW_FILE), 'utf8')
    const { integrity: _drop, ...r } = JSON.parse(snapshot) as Record<string, unknown>
    change(r)
    const secret = (host.data().storage as Record<string, string>)[KEY]
    writeFileSync(join(dir, REVIEW_FILE), JSON.stringify({ ...r, integrity: main.signatureOf(r as unknown as Review, secret) }))
  }
  try {
    const worker = await mountWorker(main, { host })
    if (options.run !== false) {
      await worker.request('review.run', {})
      await main.settled()
    }
    try {
      await body({ dir, host, worker, read, resign })
    } finally {
      await worker.deactivate()
    }
  } finally {
    exec.run = realRun
  }
}

test('the editor tab verifies what the worker signs', async () => {
  const secret = 'ab'.repeat(32)
  const review = { schema: 1, summary: 's', nested: { integrity: 'data' } } as unknown as Review
  assert.equal(await hmacSha256(secret, canonicalJson(review)), main.signatureOf(review, secret))
})

test('a storage error while reading the key never replaces the key', async () => {
  const sets: unknown[] = []
  await withReview(
    { 'storage.get': () => { throw new Error('storage down') }, 'storage.set': (i: unknown) => { sets.push(i); return { ok: true } } },
    async ({ worker }) => {
      await assert.rejects(worker.request('review.run', {}), /storage down/)
      assert.deepEqual(sets, [])
    },
    { run: false }
  )
})

test('a missing key, a bad format and a missing file are told apart', async () => {
  await withReview({}, async ({ worker, resign, dir }) => {
    resign((r) => { r.round = 0 })
    assert.match((await worker.request('review.state')).review?.reviewRejected ?? '', /does not match/)
    resign((r) => { r.state = 'bogus' })
    assert.match((await worker.request('review.state')).review?.reviewRejected ?? '', /does not match/)
    resign((r) => { r.workspaceId = 'other' })
    assert.match((await worker.request('review.state')).review?.reviewRejected ?? '', /does not match/)
    resign((r) => { r.findings = [{ id: 'F1', severity: 'huge', title: 't', detail: 'd', file: 'f', status: 'open' }] })
    assert.match((await worker.request('review.state')).review?.reviewRejected ?? '', /does not match/)
    resign((r) => { r.findings = [] })
    assert.equal((await worker.request('review.state')).review?.round, 1)
    // Reading a rejected file never replaces it; asking for a new review does, carrying nothing over.
    resign((r) => { r.round = 0 })
    assert.match((await worker.request('review.state')).review?.reviewRejected ?? '', /does not match/)
    assert.equal(JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')).round, 0)
    await worker.request('review.run', {})
    await main.settled()
    assert.equal((await worker.request('review.state')).review?.reviewRejected, undefined)
    assert.equal((await worker.request('review.state')).review?.round, 1)
    // Same file, a host that has lost the key.
    resign((r) => { r.round = 1 })
    const lost = mockHost({ results: { 'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] }, 'workspace.list': wsList(dir), 'statusBar.update': { ok: true }, 'editor.open': { opened: true } } })
    const other = await mountWorker(main, { host: lost })
    assert.match((await other.request('review.state')).review?.reviewRejected ?? '', /key that signs/)
    // The upgrade path: Review again on a host without the key signs a fresh review with a new one.
    await other.request('review.run', {})
    await main.settled()
    assert.equal((await other.request('review.state')).review?.reviewRejected, undefined)
    await other.deactivate()
    unlinkSync(join(dir, REVIEW_FILE))
    assert.equal((await worker.request('review.state')).review, null)
  })
})

test('a review cannot be written through a link made in place of its directory', async () => {
  const dir = repo()
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'review-outside-')))
  try {
    symlinkSync(outside, join(dir, '.orca'), 'junction')
  } catch {
    return // creating links needs a privilege some Windows accounts lack
  }
  const realRun = exec.run
  exec.run = async (cmd, args, o) => (cmd === 'git' ? realRun(cmd, args, o) : NONE)
  const host = mockHost({ results: { 'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] }, 'workspace.list': wsList(dir), 'editor.open': { opened: true }, 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } } })
  try {
    const worker = await mountWorker(main, { host })
    await assert.rejects(worker.request('review.run', {}), /is a link/)
    await worker.deactivate()
  } finally {
    exec.run = realRun
  }
})

test('a fix that cannot be tracked closes the terminal it launched and fails', async () => {
  const closed: string[] = []
  let dir = ''
  await withReview(
    {
      'agent.launch': () => { unlinkSync(join(dir, REVIEW_FILE)); return { terminalId: 't1' } },
      'agents.list': { agents: [] },
      'terminal.close': (i: { terminalId: string }) => { closed.push(i.terminalId); return { closed: true } }
    },
    async (ctx) => {
      dir = ctx.dir
      await assert.rejects(ctx.worker.request('review.fix', {}), /disappeared/)
      assert.deepEqual(closed, ['t1'])
    }
  )
})

test('cancelling keeps the fix when the terminal will not close', async () => {
  await withReview(
    {
      'agent.launch': { terminalId: 't1' },
      'agents.list': { agents: [{ terminalId: 't1', title: null, agent: 'claude', state: 'working', stateStartedAt: 0 }] },
      'terminal.close': () => { throw new Error('nope') }
    },
    async ({ worker, read }) => {
      await worker.request('review.fix', {})
      await assert.rejects(worker.request('review.cancelFix', { workspaceId: 'w1' }), /could not be closed/)
      assert.equal(read().fix?.terminalId, 't1')
      assert.equal(read().findings[0]?.status, 'fixing')
    }
  )
})

test('after a restart a missing terminal is polled again before a non-working fix is settled', async () => {
  const settleMs = main.timing.settleMs
  main.timing.settleMs = 40
  try {
    for (const returns of [true, false]) {
      let polls = 0
      const agents = () => {
        polls += 1
        return { agents: returns && polls > 1 ? [{ terminalId: 't1', title: null, agent: 'claude', state: 'working', stateStartedAt: 0 }] : [] }
      }
      let storage: Record<string, JsonValue> = {}
      let dir = ''
      await withReview({ 'agent.launch': { terminalId: 't1' }, 'agents.list': { agents: [{ terminalId: 't1', title: null, agent: 'claude', state: 'working', stateStartedAt: 0 }] } }, async (ctx) => {
        await ctx.worker.request('review.fix', {})
        ctx.resign((r) => { r.fix = { terminalId: 't1', ids: ['F1'], round: 1, working: false, startedAt: 1 } })
        storage = ctx.host.data().storage as Record<string, JsonValue>
        dir = ctx.dir
      })
      const host = mockHost({
        storage,
        results: { 'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] }, 'workspace.list': wsList(dir), 'agents.list': agents, 'editor.open': { opened: true }, 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } }
      } as Parameters<typeof mockHost>[0])
      const worker = await mountWorker(main, { host })
      await new Promise((r) => setTimeout(r, 200))
      await main.settled()
      const review = JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
      // Present on the second poll: still the agent's, now latched as working. Absent twice: settled and re-checked.
      if (returns) assert.deepEqual([review.fix?.working, review.state], [true, 'ready'])
      else assert.equal(review.fix, undefined)
      await worker.deactivate()
    }
  } finally {
    main.timing.settleMs = settleMs
  }
})

test('a worker restart closes the reviewer terminal a dead run left behind', async () => {
  let storage: Record<string, JsonValue> = {}
  let dir = ''
  await withReview({}, async (ctx) => {
    ctx.resign((r) => {
      r.state = 'reviewing'
    })
    storage = ctx.host.data().storage as Record<string, JsonValue>
    dir = ctx.dir
  })
  // What a crashed terminal-review run leaves behind: its terminal's record in plugin storage.
  storage['reviewer-terminal:w1'] = { terminalId: 't-orphan', workspaceId: 'w1', launchedAt: 1 }
  const closed: string[] = []
  const host = mockHost({
    storage,
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': wsList(dir),
      'agents.list': { agents: [] },
      'terminal.close': (input: { terminalId: string }) => {
        closed.push(input.terminalId)
        return { closed: true }
      },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  } as Parameters<typeof mockHost>[0])
  const worker = await mountWorker(main, { host })
  await new Promise((r) => setTimeout(r, 100))
  await main.settled()
  assert.deepEqual(closed, ['t-orphan'])
  assert.equal((host.data().storage as Record<string, unknown>)['reviewer-terminal:w1'], undefined)
  const review = JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  assert.equal(review.state, 'error')
  assert.match(review.error ?? '', /interrupted/)
  await worker.deactivate()
})

test('a finished terminal review clears its restart record and closes its terminal once', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const realRun = exec.run
  exec.run = async (cmd, args, options) => (cmd === 'git' ? realRun(cmd, args, options) : cmd === 'gh' ? NO_PR : NONE)
  const timing = { ...terminalTiming }
  Object.assign(terminalTiming, { pollMs: 0, stableMs: 0 })
  const reply = { summary: 'Adds b.', groups: [], findings: [] }
  const closed: string[] = []
  let release = false
  const host = mockHost({
    settings: { reviewerAgent: 'terminal:codex' },
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'agent.launch': () => {
        writeFileSync(join(dir, TERMINAL_REVIEWER_REPLY), JSON.stringify(reply))
        return { terminalId: 't-review' }
      },
      // Working until released; then done with the reply already written.
      'agents.list': () => ({
        agents: [{ terminalId: 't-review', title: null, agent: 'codex', state: release ? 'done' : 'working', stateStartedAt: 0 }]
      }),
      'terminal.close': (input: { terminalId: string }) => {
        closed.push(input.terminalId)
        return { closed: true }
      },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    // The launch is recorded while its reviewer works.
    for (let n = 0; n < 200 && !host.callsOf('agents.list').length; n++) await new Promise((r) => setTimeout(r, 5))
    const stored = (host.data().storage as Record<string, unknown>)['reviewer-terminal:w1'] as { terminalId?: string } | undefined
    assert.equal(stored?.terminalId, 't-review')
    release = true
    await main.settled()
    assert.equal(read().state, 'ready')
    await worker.deactivate()
    assert.deepEqual(closed, ['t-review'])
    assert.equal((host.data().storage as Record<string, unknown>)['reviewer-terminal:w1'], undefined)
  } finally {
    Object.assign(terminalTiming, timing)
    exec.run = realRun
  }
})

test('deactivate closes an in-flight terminal reviewer and drops its record', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const realRun = exec.run
  exec.run = async (cmd, args, options) => (cmd === 'git' ? realRun(cmd, args, options) : cmd === 'gh' ? NO_PR : NONE)
  const timing = { ...terminalTiming }
  Object.assign(terminalTiming, { pollMs: 0, stableMs: 0, timeoutMs: 60_000 })
  const closed: string[] = []
  let gone = false
  const host = mockHost({
    settings: { reviewerAgent: 'terminal:codex' },
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'agent.launch': { terminalId: 't-review' },
      // Working until the terminal closes; then gone, as a real close looks.
      'agents.list': () => ({ agents: gone ? [] : [{ terminalId: 't-review', title: null, agent: 'codex', state: 'working', stateStartedAt: 0 }] }),
      'terminal.close': (input: { terminalId: string }) => {
        closed.push(input.terminalId)
        gone = true
        return { closed: true }
      },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    for (let n = 0; n < 200 && !host.callsOf('agents.list').length; n++) await new Promise((r) => setTimeout(r, 5))
    const stored = (host.data().storage as Record<string, unknown>)['reviewer-terminal:w1'] as { terminalId?: string } | undefined
    assert.equal(stored?.terminalId, 't-review')
    await worker.deactivate()
    assert.ok(closed.includes('t-review'))
    assert.equal((host.data().storage as Record<string, unknown>)['reviewer-terminal:w1'], undefined)
    // The aborted wait fails the review instead of leaving it "reviewing" forever.
    await main.settled()
    assert.equal(read().state, 'error')
    assert.match(read().error ?? '', /closed/)
    // Only the reviewer terminal was closed, once by shutdown and once by the aborted wait.
    assert.deepEqual([...new Set(closed)], ['t-review'])
  } finally {
    Object.assign(terminalTiming, timing)
    exec.run = realRun
  }
})

test('deactivate during a pending reviewer launch still closes the terminal it lands', async () => {
  const dir = repo()
  const realRun = exec.run
  exec.run = async (cmd, args, options) => (cmd === 'git' ? realRun(cmd, args, options) : cmd === 'gh' ? NO_PR : NONE)
  const timing = { ...terminalTiming }
  Object.assign(terminalTiming, { pollMs: 0, stableMs: 0, timeoutMs: 60_000 })
  const closed: string[] = []
  let gone = false
  let release!: (value: { terminalId: string }) => void
  const gate = new Promise<{ terminalId: string }>((resolve) => (release = resolve))
  const host = mockHost({
    settings: { reviewerAgent: 'terminal:codex' },
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      // The launch answer arrives only after shutdown has already started waiting for it.
      'agent.launch': () => gate,
      'agents.list': () => ({ agents: gone ? [] : [{ terminalId: 't-review', title: null, agent: 'codex', state: 'working', stateStartedAt: 0 }] }),
      'terminal.close': (input: { terminalId: string }) => {
        closed.push(input.terminalId)
        gone = true
        return { closed: true }
      },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    for (let n = 0; n < 200 && !host.callsOf('agent.launch').length; n++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(host.callsOf('agent.launch').length, 1)
    // Shutdown begins while the launch is still unanswered; the answer lands mid-shutdown.
    const stopping = worker.deactivate()
    release({ terminalId: 't-review' })
    await stopping
    assert.ok(closed.includes('t-review'))
    assert.equal((host.data().storage as Record<string, unknown>)['reviewer-terminal:w1'], undefined)
    await main.settled()
  } finally {
    Object.assign(terminalTiming, timing)
    exec.run = realRun
  }
})

test('deactivate cancels a pending fix re-check', async () => {
  const dir = repo()
  const read = (): Review => JSON.parse(readFileSync(join(dir, REVIEW_FILE), 'utf8')) as Review
  const prompts: string[] = []
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd === 'git') return realRun(cmd, args, options)
    if (cmd !== 'claude') return NONE
    prompts.push(options?.input ?? '')
    return { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify({ summary: 's', groups: [], findings: [{ severity: 'bug', title: 't', detail: 'd', file: 'b.ts', line: 1 }] }) }), stderr: '' }
  }
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'feature', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: dir, branch: 'feature', hostId: 'local' }], truncated: false },
      'agent.launch': { terminalId: 't1' },
      'agents.list': { agents: [{ terminalId: 't1', title: null, agent: 'claude', state: 'working', stateStartedAt: 0 }] },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  const settleMs = main.timing.settleMs
  try {
    const worker = await mountWorker(main, { host })
    await worker.request('review.run', {})
    await main.settled()
    await worker.request('review.fix', {})
    main.timing.settleMs = 40
    // The done report schedules the re-check; the shutdown lands before its timer fires.
    await worker.emit('agent.status.changed', { workspaceId: 'x', workspaceListId: 'w1', paneKey: 'p', terminalId: 't1', receivedAt: 1, state: 'done' })
    await worker.deactivate()
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(prompts.length, 1)
    assert.equal(read().fix?.terminalId, 't1')
  } finally {
    main.timing.settleMs = settleMs
    exec.run = realRun
  }
})
