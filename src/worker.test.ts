// The whole loop against a real git repository in a temp folder; only the reviewer agent is faked.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { exec } from './git'
import { REVIEW_FILE, type Review } from './protocol'
import * as main from './worker'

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
  const realRun = exec.run
  exec.run = async (cmd, args, options) => {
    if (cmd !== 'claude') return realRun(cmd, args, options)
    prompts.push(options?.input ?? '')
    return { code: 0, stdout: JSON.stringify({ type: 'result', result: JSON.stringify(replies.shift()) }), stderr: '' }
  }
  const host = mockHost({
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
  try {
    const worker = await mountWorker(main, { host })

    // Two presses at once start one reviewer.
    await Promise.all([worker.request('review.run', {}), worker.request('review.run', {})])
    // The diff is on disk and the tab open before the reviewer answers.
    assert.equal(host.callsOf('editor.open').length, 2)
    assert.deepEqual(read().files.map((f) => [f.path, f.status]), [['a.ts', 'modified'], ['b.ts', 'added']])
    await main.settled()
    let review = read()
    assert.equal(review.state, 'ready')
    assert.deepEqual(review.groups.map((g) => g.hunks), [['h2'], ['h1']])
    assert.deepEqual(review.findings.map((f) => [f.id, f.line, f.status]), [['F1', 1, 'open']])
    // The review folder stays out of git status.
    assert.equal(execFileSync('git', ['status', '--porcelain', '.orca'], { cwd: dir }).toString(), '')

    assert.equal(prompts.length, 1)

    // Two presses at once start one fixing agent.
    const fixes = await Promise.allSettled([worker.request('review.fix', {}), worker.request('review.fix', {})])
    assert.deepEqual(fixes.map((f) => f.status).sort(), ['fulfilled', 'rejected'])
    const launch = host.calls.find((c) => c.method === 'agent.launch')?.params as { prompt: string; agent: string }
    assert.equal(launch.agent, 'claude')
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
    assert.match(prompts[1] ?? '', /<previous_findings>[\s\S]*"F1"/)
    // One round by default: nothing is left open, and no second agent starts.
    assert.equal(host.callsOf('agent.launch').length, 1)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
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
