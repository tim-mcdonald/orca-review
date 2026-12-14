// Headless reviewer backends. The review contract is agent-independent; each adapter owns only
// invocation, read-only restriction and output decoding for one CLI.
import { copyFile, link, lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exec, firstLine, type RunResult } from './git'

export const REVIEWER_AGENTS = ['claude', 'pi', 'opencode', 'agy', 'devin'] as const
export type ReviewerAgent = (typeof REVIEWER_AGENTS)[number]

export function reviewerAgent(value: string): ReviewerAgent {
  const normalized = value.trim().toLowerCase()
  const agent = normalized === 'antigravity' ? 'agy' : normalized
  if ((REVIEWER_AGENTS as readonly string[]).includes(agent)) return agent as ReviewerAgent
  throw new Error(`Unknown reviewer agent "${value}". Use one of: ${REVIEWER_AGENTS.join(', ')}; or terminal:<agent> for any Orca agent with normal terminal permissions`)
}

const WORKSPACE_CUSTOMIZATIONS = new Set([
  '.git',
  '.agents',
  '.agent',
  '_agents',
  '_agent',
  '.claude',
  '.devin',
  '.opencode',
  '.orca',
  'agents.md',
  'claude.md',
  'gemini.md'
])

/** A same-content directory outside the repository, so agents cannot discover project hooks or config. */
async function shadowWorkspace(cwd: string, parent: string): Promise<string> {
  const shadow = join(parent, 'workspace')
  await mkdir(shadow)
  for (const name of await readdir(cwd)) {
    if (WORKSPACE_CUSTOMIZATIONS.has(name.toLowerCase())) continue
    const source = join(cwd, name)
    const target = join(shadow, name)
    const stat = await lstat(source).catch(() => undefined)
    if (!stat?.isDirectory() && !stat?.isFile() && !stat?.isSymbolicLink()) continue
    if (process.platform === 'win32') {
      if (stat.isDirectory()) await symlink(source, target, 'junction')
      // Hard links fail across drives (repo on D:, temp on C:); a copy is still read-only for the source.
      else if (stat.isFile()) await link(source, target).catch(() => copyFile(source, target))
    } else await symlink(source, target)
  }
  return shadow
}

async function temporary<T>(files: Record<string, string>, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'review-loop-agent-'))
  try {
    await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(dir, name), text, 'utf8')))
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function failed(agent: string, r: RunResult, detail = ''): Error {
  return new Error(`${agent} failed: ${firstLine(detail || r.stderr) || `exit ${r.code}`}`)
}

function textReply(agent: string, r: RunResult): string {
  if (r.code !== 0 || !r.stdout.trim()) throw failed(agent, r)
  return r.stdout.trim()
}

function claudeReply(r: RunResult): string {
  let out: unknown
  try {
    out = JSON.parse(r.stdout)
  } catch {
    out = undefined
  }
  // One result object, or (newer versions) every event as a list.
  const result: unknown = Array.isArray(out) ? out.filter((e) => e?.type === 'result').at(-1) : out
  const reply = (result as { result?: unknown; is_error?: boolean } | undefined) ?? {}
  if (r.code !== 0 || reply.is_error || typeof reply.result !== 'string')
    throw failed('claude', r, typeof reply.result === 'string' ? reply.result : '')
  return reply.result
}

function opencodeReply(r: RunResult): string {
  let text = ''
  let error = ''
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue
    let event: any
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'text') text += event.part?.text ?? event.text ?? ''
    if (event.type === 'error') error = event.error?.data?.message ?? event.error?.message ?? event.error?.name ?? error
  }
  if (r.code !== 0 || error || !text.trim()) throw failed('opencode', r, error)
  return text.trim()
}

function agyReply(r: RunResult): string {
  let result: { status?: string; response?: unknown; error?: unknown } | undefined
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line)
      if (event.event === 'result') result = event.result
    } catch {
      // Progress lines are diagnostics, not the answer.
    }
  }
  if (r.code !== 0 || !result || result.status !== 'SUCCESS' || typeof result.response !== 'string')
    throw failed('agy', r, typeof result?.error === 'string' ? result.error : '')
  return result.response.trim()
}

const READ_ONLY_TOOLS = 'Read,Grep,Glob'

async function askClaude(cwd: string, prompt: string, model: string): Promise<string> {
  const r = await exec.run(
    'claude',
    [
      '-p',
      '--output-format',
      'json',
      '--tools',
      READ_ONLY_TOOLS,
      '--allowedTools',
      READ_ONLY_TOOLS,
      // Anything else that would ask for permission is denied, not waited on.
      '--permission-mode',
      'dontAsk',
      '--strict-mcp-config',
      '--setting-sources',
      'user',
      '--settings',
      JSON.stringify({ disableAllHooks: true }),
      '--no-session-persistence',
      '--disable-slash-commands',
      ...(model ? ['--model', model] : [])
    ],
    { cwd, input: prompt, timeoutMs: 20 * 60_000 }
  )
  return claudeReply(r)
}

async function askPi(cwd: string, prompt: string, model: string): Promise<string> {
  const r = await exec.run(
    'pi',
    [
      '--print',
      '--tools',
      'read,grep,find,ls',
      '--no-session',
      '--no-mcp',
      '--no-extensions',
      '--no-skills',
      '--no-prompt-templates',
      '--no-context-files',
      ...(model ? ['--model', model] : [])
    ],
    { cwd, input: prompt, timeoutMs: 20 * 60_000 }
  )
  return textReply('pi', r)
}

const OPENCODE_REVIEWER_CONFIG = {
  share: 'disabled',
  policies: [
    { action: 'plugin.use', resource: '*', effect: 'deny' },
    { action: 'mcp.use', resource: '*', effect: 'deny' },
    { action: 'skill.use', resource: '*', effect: 'deny' },
    { action: 'websearch.use', resource: '*', effect: 'deny' }
  ],
  agents: {
    reviewloop: {
      description: 'Review Loop read-only reviewer',
      mode: 'primary',
      // The last match wins: deny every current and future action, then open local discovery only.
      permissions: [
        { action: '*', resource: '*', effect: 'deny' },
        { action: 'read', resource: '*', effect: 'allow' },
        { action: 'glob', resource: '*', effect: 'allow' },
        { action: 'grep', resource: '*', effect: 'allow' },
        { action: 'list', resource: '*', effect: 'allow' }
      ]
    }
  }
}

async function askOpencode(cwd: string, prompt: string, model: string): Promise<string> {
  const r = await exec.run(
    'opencode',
    [
      'run',
      '--standalone',
      '--format',
      'json',
      '--archived',
      '--agent',
      'reviewloop',
      ...(model ? ['--model', model] : [])
    ],
    {
      cwd,
      input: prompt,
      timeoutMs: 20 * 60_000,
      // Inline configuration outranks project .opencode files, so the reviewed tree cannot
      // redefine the reviewer or loosen its permissions.
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify(OPENCODE_REVIEWER_CONFIG),
        OPENCODE_DISABLE_PROJECT_CONFIG: '1'
      }
    }
  )
  return opencodeReply(r)
}

const AGY_REVIEWER_SETTINGS = {
  agentMode: '',
  toolPermission: 'request-review',
  permissions: {
    allow: ['read_file(*)'],
    deny: ['write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)', 'unsandboxed(*)']
  }
}

async function askAgy(cwd: string, prompt: string, model: string): Promise<string> {
  return temporary({}, async (dir) => {
    const r = await exec.run(
      'agy',
      [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--disable-slash-commands',
        '--settings',
        JSON.stringify(AGY_REVIEWER_SETTINGS),
        ...(model ? ['--model', model] : [])
      ],
      {
          cwd: await shadowWorkspace(cwd, dir),
          input: `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`,
          timeoutMs: 20 * 60_000
        }
    )
    return agyReply(r)
  })
}

const DEVIN_REVIEWER_CONFIG = {
  permission_mode: 'normal',
  subagents_enabled: false,
  read_config_from: {
    agents_standard: false,
    cursor: false,
    windsurf: false,
    claude: false,
    copilot: false,
    codex: false,
    kiro: false,
    opencode: false,
    zed: false
  },
  permissions: {
    deny: [
      'exec',
      'edit',
      'write',
      'fetch',
      'run_subagent',
      'read_subagent',
      'mcp__*',
      'Exec(*)',
      'Write(**)',
      'Fetch(*)'
    ]
  }
}

async function askDevin(cwd: string, prompt: string, model: string): Promise<string> {
  return temporary(
    { 'prompt.txt': prompt, 'config.json': JSON.stringify(DEVIN_REVIEWER_CONFIG) },
    async (dir) => {
      const r = await exec.run(
        'devin',
        [
          '--print',
          '--prompt-file',
          join(dir, 'prompt.txt'),
          '--config',
          join(dir, 'config.json'),
          '--permission-mode',
          'normal',
          '--respect-workspace-trust',
          'false',
          ...(model ? ['--model', model] : [])
        ],
        { cwd: await shadowWorkspace(cwd, dir), timeoutMs: 20 * 60_000 }
      )
      return textReply('devin', r)
    }
  )
}

/** Asks the configured reviewer, headless and read-only, in the workspace. */
export async function askReviewer(cwd: string, prompt: string, model: string, agent = 'claude'): Promise<string> {
  switch (reviewerAgent(agent)) {
    case 'claude':
      return askClaude(cwd, prompt, model)
    case 'pi':
      return askPi(cwd, prompt, model)
    case 'opencode':
      return askOpencode(cwd, prompt, model)
    case 'agy':
      return askAgy(cwd, prompt, model)
    case 'devin':
      return askDevin(cwd, prompt, model)
  }
}
