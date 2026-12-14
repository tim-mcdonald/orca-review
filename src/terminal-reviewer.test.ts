import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { TERMINAL_REVIEWER_PROMPT, askOrcaTerminalReviewer, terminalTiming } from './terminal-reviewer'


test('the terminal reviewer does not consume a reply while its content is still changing', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review-loop-terminal-')))
  const reply = join(dir, '.orca', 'review-loop', 'reviewer-reply.json')
  mkdirSync(join(dir, '.orca', 'review-loop'), { recursive: true })
  writeFileSync(reply, '{"summary":"')
  let polls = 0
  const timing = { ...terminalTiming }
  terminalTiming.pollMs = 2
  terminalTiming.stableMs = 40
  terminalTiming.missingReplyMs = 10_000
  const orca = {
    host: {
      has: () => false,
      call: async (method: string) => {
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
