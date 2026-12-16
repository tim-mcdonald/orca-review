import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { MAX_REPLY_BYTES, TERMINAL_REVIEWER_PROMPT, askOrcaTerminalReviewer, closeRecordedTerminalReviewers, terminalReviewerAgent, terminalTiming } from './terminal-reviewer'


test('the terminal reviewer does not consume a reply while its content is still changing', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review-loop-terminal-')))
  const reply = join(dir, '.orca', 'review-loop', 'reviewer-reply.json')
  mkdirSync(join(dir, '.orca', 'review-loop'), { recursive: true })
  writeFileSync(reply, '{"summary":"')
  let polls = 0
  let closed = ''
  const timing = { ...terminalTiming }
  terminalTiming.pollMs = 2
  terminalTiming.stableMs = 40
  terminalTiming.missingReplyMs = 10_000
  const orca = {
    host: {
      has: () => false,
      call: async (method: string, params: { terminalId?: string }) => {
        if (method === 'terminal.close') return void (closed = params.terminalId ?? '')
        if (method === 'agent.launch') return { terminalId: 't-review' }
        if (method === 'agents.list') {
          polls++
          if (polls === 10) writeFileSync(reply, '{"summary":"complete"}')
          return { agents: [{ terminalId: 't-review', title: null, agent: 'codex', state: 'done', stateStartedAt: 0 }] }
        }
        throw new Error(`unexpected ${method}`)
      }
    }
  } as unknown as OrcaWorkerApi
  try {
    assert.equal(await askOrcaTerminalReviewer(orca, { id: 'w1', path: dir }, 'secret prompt', 'codex'), '{"summary":"complete"}')
    assert.ok(polls > 10)
    assert.equal(closed, 't-review')
  } finally {
    Object.assign(terminalTiming, timing)
  }
})

test('the terminal reviewer refuses a symlinked reply instead of reading through it', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review-loop-terminal-')))
  const outside = join(dir, 'outside.json')
  const reply = join(dir, '.orca', 'review-loop', 'reviewer-reply.json')
  mkdirSync(join(dir, '.orca', 'review-loop'), { recursive: true })
  writeFileSync(outside, '{"summary":"outside"}')
  symlinkSync(outside, reply)
  const timing = { ...terminalTiming }
  terminalTiming.pollMs = 0
  terminalTiming.stableMs = 0
  terminalTiming.missingReplyMs = 0
  const orca = {
    host: {
      has: () => false,
      call: async (method: string) => {
        if (method === 'agent.launch') return { terminalId: 't-review' }
        if (method === 'agents.list') return { agents: [{ terminalId: 't-review', title: null, agent: 'codex', state: 'done', stateStartedAt: 0 }] }
        throw new Error(`unexpected ${method}`)
      }
    }
  } as unknown as OrcaWorkerApi
  try {
    await assert.rejects(askOrcaTerminalReviewer(orca, { id: 'w1', path: dir }, 'secret prompt', 'codex'), /link|regular file/)
  } finally {
    Object.assign(terminalTiming, timing)
  }
})

test('the terminal reviewer refuses a symlinked prompt path instead of writing through it', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review-loop-terminal-')))
  const outside = join(dir, 'outside.md')
  const prompt = join(dir, TERMINAL_REVIEWER_PROMPT)
  mkdirSync(join(dir, '.orca', 'review-loop'), { recursive: true })
  symlinkSync(outside, prompt)
  const orca = {
    host: {
      has: () => false,
      call: async () => {
        throw new Error('launch should not be reached')
      }
    }
  } as unknown as OrcaWorkerApi

  await assert.rejects(askOrcaTerminalReviewer(orca, { id: 'w1', path: dir }, 'secret prompt', 'claude'), /link/)
  assert.equal(existsSync(outside), false)
})

test('the terminal reviewer refuses an oversized reply', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review-loop-terminal-')))
  mkdirSync(join(dir, '.orca', 'review-loop'), { recursive: true })
  const reply = join(dir, '.orca', 'review-loop', 'reviewer-reply.json')
  const orca = {
    host: {
      has: () => false,
      call: async (method: string) => {
        // The stale reply is removed before launch, so the oversized one appears with the launch.
        if (method === 'agent.launch') {
          writeFileSync(reply, 'x'.repeat(MAX_REPLY_BYTES + 1))
          return { terminalId: 't-review' }
        }
        return { agents: [{ terminalId: 't-review', title: null, agent: 'codex', state: 'done', stateStartedAt: 0 }] }
      }
    }
  } as unknown as OrcaWorkerApi
  const timing = { ...terminalTiming }
  terminalTiming.pollMs = 0
  try {
    await assert.rejects(askOrcaTerminalReviewer(orca, { id: 'w1', path: dir }, 'p', 'codex'), /larger than/)
  } finally {
    Object.assign(terminalTiming, timing)
  }
})

test('the orphan sweep falls back to workspace record keys when storage keys cannot be listed', async () => {
  for (const mode of ['missing', 'fails']) {
    const closed: string[] = []
    const deleted: string[] = []
    let keysCalls = 0
    const orca = {
      host: {
        has: (method: string) => mode === 'fails' && method === 'storage.keys',
        call: async (method: string, params: { key?: string; terminalId?: string }) => {
          if (method === 'storage.keys') {
            keysCalls++
            throw new Error('storage down')
          }
          if (method === 'workspace.list')
            return { workspaces: [{ id: 'w1', kind: 'worktree', name: 'api', path: '/repo', branch: 'main', hostId: 'local' }], truncated: false }
          if (method === 'storage.get') return { value: { terminalId: 't-orphan', workspaceId: 'w1', launchedAt: 1 } }
          if (method === 'terminal.close') {
            closed.push(params.terminalId ?? '')
            return { closed: true }
          }
          if (method === 'storage.delete') {
            deleted.push(params.key ?? '')
            return { ok: true }
          }
          throw new Error(`unexpected ${method}`)
        }
      }
    } as unknown as OrcaWorkerApi

    await closeRecordedTerminalReviewers(orca)
    assert.equal(keysCalls, mode === 'fails' ? 1 : 0)
    assert.deepEqual(closed, ['t-orphan'])
    assert.deepEqual(deleted, ['reviewer-terminal:w1'])
  }
})

test('terminal reviewer agent ids keep their case, dashes and dots', () => {
  assert.equal(terminalReviewerAgent(' Terminal:My-Agent.v2 '), 'My-Agent.v2')
  assert.equal(terminalReviewerAgent('claude'), null)
})
