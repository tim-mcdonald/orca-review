import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assert, test } from 'orca/testing'
import * as ts from 'typescript'
import { exec, type RunOptions, type RunResult } from './git'
import {
  AGY_REVIEWER_HOOK,
  DEVIN_REVIEWER_HOOK,
  askReviewer,
  claudeSupportsRestricted,
  resetClaudeProbe,
  reviewerAgent,
  shadowLimits,
  shadowWorkspace,
  staleMs,
  withReviewerMirror
} from './reviewer'
import { UNCONFINED_REVIEWERS } from './protocol'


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

test('claude runs headless with confined read tools and decodes the result envelope', async () => {
  let seen: { args: string[]; input?: string } | undefined
  resetClaudeProbe()
  await fake(
    (cmd, args, options) => {
      assert.equal(cmd, 'claude')
      if (args[0] === '--help') return { code: 0, stdout: '  --restricted  Restricted mode', stderr: '' }
      seen = { args, input: options?.input }
      return { code: 0, stdout: JSON.stringify({ type: 'result', result: '{"summary":"ok"}' }), stderr: '' }
    },
    async () => {
      assert.equal(await askReviewer('/repo', 'review this', 'opus', 'claude'), '{"summary":"ok"}')
    }
  )
  assert.equal(seen?.input, 'review this')
  assert.deepEqual(seen?.args.filter((a) => ['--model', 'opus'].includes(a)), ['--model', 'opus'])
  for (const flag of ['--restricted', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands'])
    assert.ok(seen?.args.includes(flag), flag)
  assert.ok(seen?.args.includes('Read,Glob'))
  // Bare allowedTools preapproval would also approve reads outside the workspace;
  // dontAsk must keep that boundary instead.
  assert.equal(seen?.args.includes('--allowedTools'), false)
  const settings = JSON.parse(seen?.args[(seen?.args.indexOf('--settings') ?? -1) + 1] ?? '{}') as {
    disableAllHooks?: boolean
    permissions?: { blockReadsOutsideWorkingDirectories?: boolean; deny?: string[] }
  }
  assert.equal(settings.disableAllHooks, true)
  assert.equal(settings.permissions?.blockReadsOutsideWorkingDirectories, true)
  // Case-insensitive in effect: every letter is a [xX] class.
  for (const rule of ['Read(.[eE][nN][vV])', 'Read(.[eE][nN][vV].*)', 'Read(**/.[sS][sS][hH]/**)', 'Read(**/.[gG][iI][tT]/**)', 'Read(*.[pP][eE][mM])', 'Read(*.[tT][fF][vV][aA][rR][sS])'])
    assert.ok(settings.permissions?.deny?.includes(rule), rule)
})

test('pi reads the prompt on stdin, disables project resources, and loads only the boundary extension', async () => {
  let promptText = ''
  let extension = ''
  await fake(
    (cmd, args, options) => {
      assert.equal(cmd, 'pi')
      promptText = options?.input ?? ''
      assert.ok(!args.some((a) => a.startsWith('@')))
      assert.ok(args.includes('--no-extensions'))
      const at = args.indexOf('--extension')
      assert.ok(at >= 0)
      extension = readFileSync(args[at + 1] ?? '', 'utf8')
      return { code: 0, stdout: '{"summary":"pi"}\n', stderr: '' }
    },
    async () => {
      assert.equal(await askReviewer('/repo', 'review from pi', 'sonnet:high', 'pi'), '{"summary":"pi"}')
    }
  )
  assert.equal(promptText, 'review from pi')
  assert.match(extension, /tool_call/)
  assert.match(extension, /realpath/)
  assert.match(extension, /\.env/)
  assert.match(extension, /tool_result/)
  assert.ok(!extension.includes("'grep'"))
  const parsed = ts.transpileModule(extension, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    reportDiagnostics: true,
    fileName: 'review-loop-boundary.ts'
  })
  assert.deepEqual((parsed.diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error).map((d) => d.messageText), [])

  // The generated file is plain JavaScript: load it once and exercise the hooks Pi receives.
  const root = workspace()
  mkdirSync(join(root, '.aws'), { recursive: true })
  writeFileSync(join(root, '.env'), 'TOKEN=workspace-secret\n')
  writeFileSync(join(root, '.aws', 'credentials'), 'aws_secret_access_key=workspace-secret\n')
  const moduleFile = join(mkdtempSync(join(tmpdir(), 'review-loop-boundary-')), 'boundary.mjs')
  writeFileSync(moduleFile, extension)
  const loaded = (await import(pathToFileURL(moduleFile).href)) as {
    default: (pi: { on: (name: string, fn: unknown) => void }) => void
  }
  const hooks = new Map<string, unknown>()
  loaded.default({ on: (name, fn) => void hooks.set(name, fn) })
  const toolCall = hooks.get('tool_call') as (
    event: { toolName: string; input?: { path?: string } },
    ctx: { cwd: string }
  ) => Promise<{ block?: boolean } | undefined>
  const toolResult = hooks.get('tool_result') as (event: { toolName: string; content: { type: string; text: string }[] }) => { isError?: boolean } | undefined
  assert.equal((await toolCall({ toolName: 'read', input: { path: '.env' } }, { cwd: root }))?.block, true)
  assert.equal((await toolCall({ toolName: 'read', input: { path: '../outside' } }, { cwd: root }))?.block, true)
  assert.equal((await toolCall({ toolName: 'read', input: { path: 'a.ts' } }, { cwd: root }))?.block, undefined)
  for (const path of ['~/.pi/agent/auth.json', '@a.ts', 'a.ts\0.env'])
    assert.equal((await toolCall({ toolName: 'read', input: { path } }, { cwd: root }))?.block, true, path)
  assert.equal((await toolCall({ toolName: 'grep', input: { path: '.' } }, { cwd: root }))?.block, true)
  assert.equal((await toolCall({ toolName: 'read', input: { path: '.git/config' } }, { cwd: root }))?.block, true)
  assert.equal(
    toolResult({ toolName: 'read', content: [{ type: 'text', text: '-----BEGIN PRIVATE KEY-----' }] })?.isError,
    true
  )
  rmSync(root, { recursive: true, force: true })
})

test('opencode uses a plugin-owned read-only reviewer config and joins text events', async () => {
  const dir = workspace()
  let config = ''
  let input = ''
  let argsSeen: string[] = []
  let shadow = ''
  let shadowHasA = false
  let shadowHasAgents = true
  await fake(
    (cmd, args, options) => {
      assert.equal(cmd, 'opencode')
      argsSeen = args
      input = options?.input ?? ''
      shadow = options?.cwd ?? ''
      shadowHasA = existsSync(join(shadow, 'a.ts'))
      shadowHasAgents = existsSync(join(shadow, 'AGENTS.md'))
      assert.equal(options?.env?.OPENCODE_DISABLE_PROJECT_CONFIG, '1')
      config = options?.env?.OPENCODE_CONFIG_CONTENT ?? ''
      return {
        code: 0,
        stdout: `${JSON.stringify({ type: 'text', part: { text: '{"summary":"' } })}\n${JSON.stringify({ type: 'text', part: { text: 'open"}' } })}\n`,
        stderr: ''
      }
    },
    async () => {
      assert.equal(await askReviewer(dir, 'review from opencode', 'anthropic/claude-sonnet-5-5', 'opencode'), '{"summary":"open"}')
    }
  )
  rmSync(dir, { recursive: true, force: true })
  // The reviewer runs in the filtered mirror, not the repository itself.
  assert.notEqual(shadow, dir)
  assert.equal(shadowHasA, true)
  assert.equal(shadowHasAgents, false)
  assert.equal(input, 'review from opencode')
  assert.deepEqual(argsSeen.slice(0, 7), ['run', '--standalone', '--format', 'json', '--archived', '--agent', 'reviewloop'])
  const parsed = JSON.parse(config)
  const rules = parsed.agents.reviewloop.permissions as { action: string; resource?: string; effect: string }[]
  assert.equal(rules.find((r) => r.action === '*')?.effect, 'deny')
  assert.equal(rules.find((r) => r.action === 'read')?.effect, 'allow')
  assert.ok(rules.findIndex((r) => r.action === '*') < rules.findIndex((r) => r.action === 'read'))
  assert.equal(parsed.share, 'disabled')
  assert.ok(parsed.policies.some((r: { action: string }) => r.action === 'plugin.use'))
  assert.deepEqual(parsed.plugins, ['-*', 'opencode.*'])
  const readAllow = rules.findIndex((r) => r.action === 'read' && r.effect === 'allow')
  assert.ok(rules.findIndex((r) => r.action === 'read' && r.resource === '*.env' && r.effect === 'deny') > readAllow)
  assert.ok(rules.findIndex((r) => r.action === 'read' && r.resource === '*.env.*' && r.effect === 'deny') > readAllow)
  for (const resource of ['*.git/*', '*.tfvars', '*terraform.tfstate*', '*kubeconfig', '*service-account*.json'])
    assert.ok(rules.some((r) => r.action === 'read' && r.resource === resource && r.effect === 'deny'), resource)
  // OpenCode's grep permission names the search regex, not the path, so it cannot be confined to
  // non-secret files. The reviewer gets read/glob/list only.
  assert.equal(rules.some((r) => r.action === 'grep' && r.effect === 'allow'), false)
  for (const resource of ['*.envrc', '*id_rsa*', '*id_ed25519*', '*.pem', '*.key', '*.p12', '*.pfx', '*.netrc', '*.git-credentials', '*.aws/*', '*.ssh/*'])
    assert.ok(
      rules.findIndex((r) => r.action === 'read' && r.resource === resource && r.effect === 'deny') > readAllow,
      `read deny for ${resource}`
    )
  assert.ok(rules.some((r) => r.action === 'external_directory' && r.effect === 'deny'))
})

test('opencode text events are deduplicated by part id', async () => {
  const dir = workspace()
  await fake(
    (cmd) => {
      assert.equal(cmd, 'opencode')
      const part = { id: 'p1', text: '{"summary":"open"}' }
      return { code: 0, stdout: `${JSON.stringify({ type: 'text', part })}\n${JSON.stringify({ type: 'text', part })}\n`, stderr: '' }
    },
    async () => {
      assert.equal(await askReviewer(dir, 'review', '', 'opencode'), '{"summary":"open"}')
    }
  )
  rmSync(dir, { recursive: true, force: true })
})

test('agy reads the prompt on stdin in a customization-free shadow workspace', async () => {
  const dir = workspace()
  writeFileSync(join(dir, '.env'), 'CANARY=not-a-real-secret\n')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', '.env'), 'CANARY=not-a-real-secret\n')
  symlinkSync('/etc/passwd', join(dir, 'outside-link'))
  let input = ''
  let settings = ''
  let shadow = ''
  let hookConfig = ''
  let hookScript = ''
  let shadowHasA = false
  let shadowHasAgents = true
  let shadowHasEnv = true
  let shadowHasNestedEnv = true
  let shadowHasOutsideLink = true
  let shadowAIsLink = true
  let shadowSourceUnchanged = false
  await fake(
    (cmd, args, options) => {
      assert.equal(cmd, 'agy')
      input = options?.input ?? ''
      shadow = options?.cwd ?? ''
      shadowHasA = readFileSync(join(shadow, 'a.ts'), 'utf8') === 'export const a = 1\n'
      shadowHasAgents = existsSync(join(shadow, 'AGENTS.md'))
      shadowHasEnv = existsSync(join(shadow, '.env'))
      shadowHasNestedEnv = existsSync(join(shadow, 'src', '.env'))
      shadowHasOutsideLink = existsSync(join(shadow, 'outside-link'))
      shadowAIsLink = lstatSync(join(shadow, 'a.ts')).isSymbolicLink()
      writeFileSync(join(shadow, 'a.ts'), 'shadow-only edit\n')
      shadowSourceUnchanged = readFileSync(join(dir, 'a.ts'), 'utf8') === 'export const a = 1\n'
      settings = args[args.indexOf('--settings') + 1] ?? ''
      hookConfig = readFileSync(join(shadow, '.agents', 'hooks.json'), 'utf8')
      hookScript = readFileSync(join(shadow, '.agents', 'reviewloop-hook.sh'), 'utf8')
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
  // The shadow is a filtered mirror, not a tree of symlinks: credential files and links that
  // would escape the workspace are absent rather than merely denied path-by-path.
  assert.equal(shadowHasEnv, false)
  assert.equal(shadowHasNestedEnv, false)
  assert.equal(shadowHasOutsideLink, false)
  assert.equal(shadowAIsLink, false)
  assert.equal(shadowSourceUnchanged, true)
  const parsed = JSON.parse(settings)
  assert.equal(parsed.agentMode, '')
  rmSync(dir, { recursive: true, force: true })
  assert.ok(parsed.permissions.deny.includes('command(*)'))
  assert.ok(parsed.permissions.deny.includes('write_file(*)'))
  assert.ok(parsed.permissions.deny.includes('download_url(*)'))
  assert.equal(parsed.permissions.allow.includes('read_file(*)'), false)
  assert.ok(parsed.permissions.allow.includes(`read_file(${shadow})`))
  assert.equal(parsed.allowNonWorkspaceAccess, false)
  // agy's permission actions cannot cover web search, workflows, subagents or MCP
  // resources, so a workspace hook default-denies every tool outside the read-only set.
  const hooks = JSON.parse(hookConfig) as { reviewloop?: { PreToolUse?: { matcher?: string; hooks?: { command?: string }[] }[] } }
  const command = hooks.reviewloop?.PreToolUse?.[0]?.hooks?.[0]?.command ?? ''
  assert.equal(hooks.reviewloop?.PreToolUse?.[0]?.matcher, '*')
  assert.ok(command.includes(join(shadow, '.agents', 'reviewloop-hook.sh')))
  assert.match(hookScript, /read_file\|view_file/)
  assert.match(hookScript, /decision":"deny/)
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
      // The hook script sits next to the config in the same temp dir; read it before cleanup.
      const hookPath = (JSON.parse(files.config).hooks?.PreToolUse?.[0]?.hooks?.[0]?.command as string | undefined)?.replace(/^\/bin\/sh '/, '').replace(/'$/, '') ?? ''
      files.hook = hookPath ? readFileSync(hookPath, 'utf8') : ''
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
  assert.equal(parsed.permissions.deny.includes('fetch'), false)
  assert.ok(parsed.permissions.deny.includes('webfetch'))
  assert.ok((parsed.disabled_tools as string[]).includes('exec'))
  assert.ok((parsed.disabled_tools as string[]).includes('webfetch'))
  assert.ok((parsed.disabled_tools as string[]).includes('web_search'))
  assert.ok(parsed.permissions.deny.includes('Write(**)'))
  assert.ok(parsed.permissions.deny.includes('mcp__*'))
  assert.ok(parsed.permissions.deny.includes('web_search'))
  assert.ok(parsed.permissions.deny.includes('Read(**/.env.*)'))
  assert.ok(parsed.permissions.deny.includes('Read(**/.git/**)'))
  assert.ok(parsed.permissions.deny.includes('Read(~/.ssh/**)'))
  assert.ok(parsed.permissions.deny.includes('Read(~/.local/share/devin/**)'))
  for (const rule of ['Read(~/.claude/**)', 'Read(~/.config/opencode/**)', 'Read(~/.config/gcloud/**)', 'Read(~/.codex/**)', 'Read(~/.gemini/**)', 'Read(~/.zsh_history)', 'Read(~/.npmrc)', 'Read(/proc/**)', 'Read(~/.local/share/opencode/**)', 'Read(~/.terraform.d/**)', 'Read(~/.azure/**)', 'Read(~/Library/Keychains/**)', 'Read(~/.pi/**)'])
    assert.ok(parsed.permissions.deny.includes(rule), rule)
  // Devin Cloud MCP servers and personal plugins stay out of reviewer sessions.
  assert.equal(parsed.read_config_from.cloud, false)
  for (const tool of ['browser_preview', 'request_scope', 'add_workspace_directory', 'skill', 'mcp_call_tool'])
    assert.ok((parsed.disabled_tools as string[]).includes(tool), tool)
  // disabled_tools cannot reach the MCP meta-tools, skill or read_page_content, so a
  // PreToolUse hook default-denies every tool outside the read-only set.
  const hookEntry = (parsed.hooks?.PreToolUse as { matcher?: string; hooks?: { command?: string }[] }[] | undefined)?.[0]
  assert.equal(hookEntry?.matcher, '')
  assert.match(files.hook ?? '', /read\|grep\|glob/)
  assert.match(files.hook ?? '', /decision":"block/)
  assert.notEqual(shadow, dir)
  assert.equal(shadowHasDevin, false)
  rmSync(dir, { recursive: true, force: true })
})


test('agy refuses an empty successful response instead of passing it on as a reply', async () => {
  await assert.rejects(
    fake(
      () => ({ code: 0, stdout: `${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '' } })}\n`, stderr: '' }),
      () => askReviewer(workspace(), 'review', '', 'agy')
    ),
    /agy failed:/
  )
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

test('shadow workspace skips generated dirs, nested customizations stay, links and oversize are handled', async () => {
  const dir = workspace()
  mkdirSync(join(dir, 'node_modules'))
  writeFileSync(join(dir, 'node_modules', 'x.js'), 'x')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'AGENTS.md'), 'nested docs')
  writeFileSync(join(dir, '.env.example'), 'KEY=\n')
  const outside = mkdtempSync(join(tmpdir(), 'review-loop-outside-'))
  writeFileSync(join(outside, 'secret.txt'), 'outside')
  let linked = true
  try {
    symlinkSync(outside, join(dir, 'dirlink'), 'dir')
  } catch {
    linked = false // Windows without link privilege
  }
  const seen: Record<string, boolean> = {}
  await fake(
    (_cmd, _args, options) => {
      const shadow = options?.cwd ?? ''
      seen.modules = existsSync(join(shadow, 'node_modules'))
      seen.nested = existsSync(join(shadow, 'src', 'AGENTS.md'))
      seen.example = existsSync(join(shadow, '.env.example'))
      seen.link = existsSync(join(shadow, 'dirlink'))
      return { code: 0, stdout: '{"summary":"devin"}\n', stderr: '' }
    },
    () => askReviewer(dir, 'review', '', 'devin')
  )
  assert.equal(seen.modules, false)
  assert.equal(seen.nested, true)
  assert.equal(seen.example, true)
  if (linked) assert.equal(seen.link, false)

  rmSync(dir, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
  assert.deepEqual(UNCONFINED_REVIEWERS, ['devin'])
})

test('claude refuses to run when --restricted is unsupported', async () => {
  let ran = false
  resetClaudeProbe()
  await assert.rejects(
    fake(
      (_cmd, args) => {
        if (args[0] === '--help') return { code: 0, stdout: '  --tools <tools...>', stderr: '' }
        ran = true
        return { code: 0, stdout: JSON.stringify({ type: 'result', result: 'ok' }), stderr: '' }
      },
      async () => {
        await askReviewer('/repo', 'p', '', 'claude')
        assert.equal(await claudeSupportsRestricted(), false)
      }
    ),
    /--restricted/
  )
  resetClaudeProbe()
  // The weaker allowedTools/settings-sources fallback must never launch: it cannot
  // keep user and project customization out of the review.
  assert.equal(ran, false)
})

test('mirror keeps nested build/vendor dirs, skips root-level generated trees, and enforces caps', async () => {
  const dir = workspace()
  for (const d of ['src/build', 'vendor', 'node_modules', 'pkg/node_modules']) mkdirSync(join(dir, d), { recursive: true })
  for (const f of ['src/build/x.ts', 'vendor/v.go', 'node_modules/n.js', 'pkg/node_modules/n.js']) writeFileSync(join(dir, f), 'x\n')
  const parent = mkdtempSync(join(tmpdir(), 'review-loop-shadow-'))
  const shadow = await shadowWorkspace(dir, parent)
  assert.ok(existsSync(join(shadow, 'src/build/x.ts')))
  assert.equal(existsSync(join(shadow, 'vendor')), false)
  assert.equal(existsSync(join(shadow, 'node_modules')), false)
  assert.equal(existsSync(join(shadow, 'pkg/node_modules')), false)

  const real = { ...shadowLimits }
  shadowLimits.files = 1
  try {
    await assert.rejects(shadowWorkspace(dir, mkdtempSync(join(tmpdir(), 'review-loop-shadow-'))), /too large to mirror/)
  } finally {
    Object.assign(shadowLimits, real)
  }
  shadowLimits.bytes = 1
  try {
    await assert.rejects(shadowWorkspace(dir, mkdtempSync(join(tmpdir(), 'review-loop-shadow-'))), /too large to mirror/)
  } finally {
    Object.assign(shadowLimits, real)
  }
})

test('stale temp directories are swept on the next review', async () => {
  const old = mkdtempSync(join(tmpdir(), 'review-loop-agent-'))
  const realMs = staleMs.value
  staleMs.value = -1
  try {
    await fake(
      () => ({ code: 0, stdout: 'ok', stderr: '' }),
      () => askReviewer('/repo', 'p', '', 'agy')
    ).catch(() => undefined)
  } finally {
    staleMs.value = realMs
  }
  assert.equal(existsSync(old), false)
})

test('a multi-call agy, devin or opencode review mirrors the workspace once and cleans it up', async () => {
  for (const agent of ['agy', 'devin', 'opencode']) {
    const dir = workspace()
    const cwds: string[] = []
    const reply =
      agent === 'agy'
        ? `${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } })}\n`
        : agent === 'opencode'
          ? `${JSON.stringify({ type: 'text', part: { text: 'ok' } })}\n`
          : 'ok\n'
    await fake(
      (_cmd, _args, options) => {
        cwds.push(options?.cwd ?? '')
        return { code: 0, stdout: reply, stderr: '' }
      },
      () =>
        withReviewerMirror(dir, agent, async (mirror) => {
          assert.ok(mirror)
          await Promise.all([1, 2, 3].map((n) => askReviewer(dir, `part ${n}`, '', agent, mirror)))
          cwds.push(mirror)
        })
    )
    const mirror = cwds.pop() ?? ''
    assert.equal(cwds.length, 3)
    assert.deepEqual([...new Set(cwds)], [mirror])
    assert.equal(existsSync(mirror), false)
    rmSync(dir, { recursive: true, force: true })
  }
  await withReviewerMirror('/repo', 'claude', async (mirror) => assert.equal(mirror, undefined))
})

test('agy and devin refuse to launch on Windows, where their confinement hooks fail open', async () => {
  if (process.platform === 'win32') return
  const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    for (const agent of ['agy', 'devin'])
      await assert.rejects(askReviewer('/repo', 'p', '', agent), /POSIX shell hook for read-only and network confinement/)
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('reviewer confinement hooks allow reads and deny everything else under real sh', () => {
  if (process.platform === 'win32') return
  const run = (script: string, payload: string) => spawnSync('/bin/sh', ['-c', script], { input: payload, encoding: 'utf8' })
  // Real hook payload shapes: agy uses camelCase protojson, devin snake_case fields.
  const agyPayload = (name: string, args: unknown = {}) =>
    JSON.stringify({
      artifactDirectoryPath: '/x/brain/conv',
      conversationId: 'conv',
      cwd: '/x/ws',
      hookEventName: 'PreToolUse',
      lastUserInput: 'review this diff',
      modelName: 'gemini',
      rootConversationId: 'conv',
      stepIdx: 2,
      toolCall: { args, id: 'call_16490814292865335066', name },
      transcriptPath: '/x/brain/conv/.system_generated/logs/transcript_full.jsonl',
      workspacePaths: ['/x/ws']
    })
  const devinPayload = (name: string, input: unknown = {}) =>
    JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: input, session_id: 's', prompt_id: 'p' })

  const agyRead = run(AGY_REVIEWER_HOOK, agyPayload('read_file', { Path: '/x/ws/a.txt' }))
  assert.equal(agyRead.status, 0)
  assert.equal(agyRead.stdout, '')
  const agyReorderedRead = run(
    AGY_REVIEWER_HOOK,
    '{"toolCall":{"name":"read_file","args":{"Path":"/x/ws/a.txt"},"id":"call_1"},"transcriptPath":"x"}'
  )
  assert.equal(agyReorderedRead.status, 0)
  assert.equal(agyReorderedRead.stdout, '')
  for (const payload of [
    agyPayload('search_web', { query: 'cats' }),
    // A crafted args object repeating an allowed id/name pair must not impersonate read_file,
    // even when object serialization puts it after the real name.
    agyPayload('search_web', { query: 'x', nested: { id: 'call_9', name: 'read_file' } }),
    '{"toolCall":{"name":"search_web","args":{"nested":{"id":"call_9","name":"read_file"}},"id":"call_1"},"transcriptPath":"x"}',
    'not json',
    ''
  ]) {
    const r = run(AGY_REVIEWER_HOOK, payload)
    assert.equal(r.status, 0)
    assert.match(r.stdout, /"decision":"deny"/)
  }

  const devinRead = run(DEVIN_REVIEWER_HOOK, devinPayload('read', { file_path: '/x/ws/a.txt' }))
  assert.equal(devinRead.status, 0)
  assert.equal(devinRead.stdout, '')
  const devinReorderedRead = run(
    DEVIN_REVIEWER_HOOK,
    '{"tool_input":{"file_path":"/x/ws/a.txt"},"session_id":"s","tool_name":"read","hook_event_name":"PreToolUse"}'
  )
  assert.equal(devinReorderedRead.status, 0)
  assert.equal(devinReorderedRead.stdout, '')
  const devinPrettyRead = run(DEVIN_REVIEWER_HOOK, '{\n  "tool_input": {"file_path": "/x/ws/a.txt"},\n  "tool_name": "read"\n}\n')
  assert.equal(devinPrettyRead.status, 0)
  assert.equal(devinPrettyRead.stdout, '')
  for (const payload of [
    devinPayload('skill', { command: 'list' }),
    devinPayload('mcp_call_tool', { server_name: 'browse' }),
    // Spoof attempts inside tool_input lose even when serializer order or adjacency changes.
    devinPayload('skill', { nested: { tool_name: 'read', tool_input: {} } }),
    '{"tool_input":{"nested":{"tool_name":"read","tool_input":{}}},"session_id":"s","tool_name":"skill"}',
    '{"tool_name":"skill","session_id":"s","tool_input":{"nested":{"tool_name":"read","tool_input":{}}}}',
    '{"tool_name":"skill","tool_name":"read","tool_input":{}}',
    '{"tool_name":"read","tool_input":{"x":"\\x"}}',
    'not json'
  ]) {
    const r = run(DEVIN_REVIEWER_HOOK, payload)
    assert.equal(r.status, 0)
    assert.match(r.stdout, /"decision":"block"/)
  }
})
