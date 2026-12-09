import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { exec, type RunOptions, type RunResult } from './git'
import { askReviewer, reviewerAgent } from './reviewer'


function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'review-loop-workspace-'))
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1\n')
  mkdirSync(join(dir, '.devin'))
  writeFileSync(join(dir, 'AGENTS.md'), 'untrusted instructions\n')
  return dir
}

function fake(run: (cmd: string, args: string[], options?: RunOptions) => RunResult, call: () => Promise<unknown>): Promise<unknown> {
  const real = exec.run
  exec.run = async (cmd, args, options) => run(cmd, args, options)
  return call().finally(() => {
    exec.run = real
  })
}

test('normalizes reviewer agent names and rejects unsupported ones', () => {
  assert.equal(reviewerAgent('antigravity'), 'agy')
  assert.equal(reviewerAgent(' Pi '), 'pi')
  assert.throws(() => reviewerAgent('codex'), /claude, pi, opencode, agy, devin/)
})

test('claude runs headless with only read tools and decodes the result envelope', async () => {
  let seen: { args: string[]; input?: string } | undefined
  await fake(
    (cmd, args, options) => {
      assert.equal(cmd, 'claude')
      seen = { args, input: options?.input }
      return { code: 0, stdout: JSON.stringify({ type: 'result', result: '{"summary":"ok"}' }), stderr: '' }
    },
    async () => {
      assert.equal(await askReviewer('/repo', 'review this', 'opus', 'claude'), '{"summary":"ok"}')
    }
  )
  assert.equal(seen?.input, 'review this')
  assert.deepEqual(seen?.args.filter((a) => ['--model', 'opus'].includes(a)), ['--model', 'opus'])
  for (const flag of ['--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands'])
    assert.ok(seen?.args.includes(flag), flag)
  assert.ok(seen?.args.includes('Read,Grep,Glob'))
})

test('pi reads the prompt on stdin, disables project resources, and returns final text', async () => {
  let promptText = ''
  await fake(
    (cmd, args, options) => {
      assert.equal(cmd, 'pi')
      promptText = options?.input ?? ''
      assert.ok(!args.some((a) => a.startsWith('@')))
      return { code: 0, stdout: '{"summary":"pi"}\n', stderr: '' }
    },
    async () => {
      assert.equal(await askReviewer('/repo', 'review from pi', 'sonnet:high', 'pi'), '{"summary":"pi"}')
    }
  )
  assert.equal(promptText, 'review from pi')
})

test('opencode uses a plugin-owned read-only reviewer config and joins text events', async () => {
  let config = ''
  let input = ''
  let argsSeen: string[] = []
  await fake(
    (cmd, args, options) => {
      assert.equal(cmd, 'opencode')
      argsSeen = args
      input = options?.input ?? ''
      assert.equal(options?.env?.OPENCODE_DISABLE_PROJECT_CONFIG, '1')
      config = options?.env?.OPENCODE_CONFIG_CONTENT ?? ''
      return {
        code: 0,
        stdout: `${JSON.stringify({ type: 'text', part: { text: '{"summary":"' } })}\n${JSON.stringify({ type: 'text', part: { text: 'open"}' } })}\n`,
        stderr: ''
      }
    },
    async () => {
      assert.equal(await askReviewer('/repo', 'review from opencode', 'anthropic/claude-sonnet-5-5', 'opencode'), '{"summary":"open"}')
    }
  )
  assert.equal(input, 'review from opencode')
  assert.deepEqual(argsSeen.slice(0, 7), ['run', '--standalone', '--format', 'json', '--archived', '--agent', 'reviewloop'])
  const parsed = JSON.parse(config)
  const rules = parsed.agents.reviewloop.permissions as { action: string; effect: string }[]
  assert.equal(rules.find((r) => r.action === '*')?.effect, 'deny')
  assert.equal(rules.find((r) => r.action === 'read')?.effect, 'allow')
  assert.ok(rules.findIndex((r) => r.action === '*') < rules.findIndex((r) => r.action === 'read'))
  assert.equal(parsed.share, 'disabled')
  assert.ok(parsed.policies.some((r: { action: string }) => r.action === 'plugin.use'))
})

test('agy reads the prompt on stdin in a customization-free shadow workspace', async () => {
  const dir = workspace()
  let input = ''
  let settings = ''
  let shadow = ''
  let shadowHasA = false
  let shadowHasAgents = true
  await fake(
    (cmd, args, options) => {
      assert.equal(cmd, 'agy')
      input = options?.input ?? ''
      shadow = options?.cwd ?? ''
      shadowHasA = readFileSync(join(shadow, 'a.ts'), 'utf8') === 'export const a = 1\n'
      shadowHasAgents = existsSync(join(shadow, 'AGENTS.md'))
      settings = args[args.indexOf('--settings') + 1] ?? ''
      return {
        code: 0,
        stdout: `${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '{"summary":"agy"}' } })}\n`,
        stderr: ''
      }
    },
    async () => {
      assert.equal(await askReviewer(dir, 'review from agy', 'Gemini 3 Pro', 'antigravity'), '{"summary":"agy"}')
    }
  )
  assert.deepEqual(JSON.parse(input), { event: 'user', message: { content: 'review from agy' } })
  assert.notEqual(shadow, dir)
  assert.equal(shadowHasA, true)
  assert.equal(shadowHasAgents, false)
  const parsed = JSON.parse(settings)
  assert.equal(parsed.agentMode, '')
  rmSync(dir, { recursive: true, force: true })
  assert.ok(parsed.permissions.deny.includes('command(*)'))
  assert.ok(parsed.permissions.deny.includes('write_file(*)'))
  assert.ok(parsed.permissions.allow.includes('read_file(*)'))
})

test('devin uses prompt and permission files instead of argv or project instructions', async () => {
  const dir = workspace()
  let argsSeen: string[] = []
  let shadow = ''
  let shadowHasDevin = true
  let files: Record<string, string> = {}
  await fake(
    (cmd, args, options) => {
      assert.equal(cmd, 'devin')
      argsSeen = args
      shadow = options?.cwd ?? ''
      shadowHasDevin = existsSync(join(shadow, '.devin'))
      files = {
        prompt: readFileSync(args[args.indexOf('--prompt-file') + 1] ?? '', 'utf8'),
        config: readFileSync(args[args.indexOf('--config') + 1] ?? '', 'utf8')
      }
      return { code: 0, stdout: '{"summary":"devin"}\n', stderr: '' }
    },
    async () => {
      assert.equal(await askReviewer(dir, 'review from devin', 'adaptive', 'devin'), '{"summary":"devin"}')
    }
  )
  assert.equal(files.prompt, 'review from devin')
  assert.ok(argsSeen.includes('--respect-workspace-trust'))
  const parsed = JSON.parse(files.config ?? '')
  assert.equal(parsed.subagents_enabled, false)
  assert.equal(parsed.read_config_from.claude, false)
  assert.ok(parsed.permissions.deny.includes('exec'))
  assert.ok(parsed.permissions.deny.includes('Write(**)'))
  assert.ok(parsed.permissions.deny.includes('mcp__*'))
  assert.notEqual(shadow, dir)
  assert.equal(shadowHasDevin, false)
  rmSync(dir, { recursive: true, force: true })
})

test('backend failures name the selected agent', async () => {
  await assert.rejects(
    fake(
      () => ({ code: 2, stdout: '', stderr: 'broken auth' }),
      () => askReviewer('/repo', 'review', '', 'pi')
    ),
    /pi failed: broken auth/
  )
})
