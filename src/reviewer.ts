// Headless reviewer backends. The review contract is agent-independent; each adapter owns only
// invocation, read-only restriction and output decoding for one CLI.
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exec, firstLine, type RunResult } from './git'
import { SECRET_NAME, SECRET_PARTS, credentialPath } from './sensitive'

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

/**
 * A same-content directory outside the repository, so agents cannot discover project hooks or config.
 * It is a filtered mirror rather than a tree of symlinks: a link in the repository must not become
 * a read path outside the workspace, and credential files are absent rather than merely denied.
 */
async function shadowWorkspace(cwd: string, parent: string): Promise<string> {
  const shadow = join(parent, 'workspace')
  await mkdir(shadow)
  const mirror = async (source: string, target: string, parts: readonly string[]): Promise<void> => {
    if (credentialPath(parts.join('/')) || WORKSPACE_CUSTOMIZATIONS.has((parts.at(-1) ?? '').toLowerCase())) return
    const stat = await lstat(source).catch(() => undefined)
    if (stat?.isDirectory()) {
      await mkdir(target, { recursive: true })
      for (const name of await readdir(source)) await mirror(join(source, name), join(target, name), [...parts, name])
    } else if (stat?.isFile()) {
      // Copy-on-write where the filesystem supports it, with a full copy as fallback. A hard link
      // would still be the same inode as the reviewed file, so a reviewer write could change both.
      await copyFile(source, target, constants.COPYFILE_FICLONE).catch(() => copyFile(source, target))
    }
    // Every symlink, socket, fifo and device is left out.
  }
  for (const name of await readdir(cwd)) await mirror(join(cwd, name), join(shadow, name), [name])
  // macOS and some Linux layouts reach temp directories through links; give the CLI's permission
  // matcher and the child process the same canonical spelling.
  return realpath(shadow)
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
  const chunks: string[] = []
  const byPartId = new Map<string, number>()
  let error = ''
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue
    let event: any
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'text') {
      const text = event.part?.text ?? event.text ?? ''
      const id = typeof event.part?.id === 'string' ? event.part.id : ''
      // Text events carry a whole part, not a delta: a repeated part replaces itself rather than doubling.
      if (id && byPartId.has(id)) chunks[byPartId.get(id) as number] = text
      else {
        if (id) byPartId.set(id, chunks.length)
        chunks.push(text)
      }
    }
    if (event.type === 'error') error = event.error?.data?.message ?? event.error?.message ?? event.error?.name ?? error
  }
  const text = chunks.join('')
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
  if (r.code !== 0 || !result || result.status !== 'SUCCESS' || typeof result.response !== 'string' || !result.response.trim())
    throw failed('agy', r, typeof result?.error === 'string' ? result.error : '')
  return result.response.trim()
}

const READ_ONLY_TOOLS = 'Read,Glob'
const CLAUDE_SECRET_DENIES = [
  'Read(.env)',
  'Read(.env.*)',
  'Read(.envrc)',
  'Read(.netrc)',
  'Read(.git-credentials)',
  'Read(.npmrc)',
  'Read(.pypirc)',
  'Read(.pgpass)',
  'Read(id_rsa*)',
  'Read(id_dsa*)',
  'Read(id_ecdsa*)',
  'Read(id_ed25519*)',
  'Read(*.pem)',
  'Read(*.key)',
  'Read(*.p12)',
  'Read(*.pfx)',
  'Read(.ssh/**)',
  'Read(.aws/**)',
  'Read(.gnupg/**)',
  'Read(.kube/**)',
  'Read(.docker/**)'
]
const CLAUDE_REVIEWER_SETTINGS = {
  disableAllHooks: true,
  permissions: {
    // dontAsk already refuses outside reads because they would need approval; current Claude
    // versions make that refusal explicit in every permission mode. Bare filename rules use
    // gitignore-style matching and cover credential-shaped files at any depth in the workspace.
    blockReadsOutsideWorkingDirectories: true,
    deny: CLAUDE_SECRET_DENIES
  }
}

async function askClaude(cwd: string, prompt: string, model: string): Promise<string> {
  const r = await exec.run(
    'claude',
    [
      '-p',
      '--output-format',
      'json',
      '--tools',
      READ_ONLY_TOOLS,
      // Anything else that would ask for permission is denied, not waited on.
      '--permission-mode',
      'dontAsk',
      // Restricted mode confines the built-in file tools and ignores user/project customization;
      // the explicit settings below still load. Older Claude versions fail closed on the flag.
      '--restricted',
      '--strict-mcp-config',
      '--settings',
      JSON.stringify(CLAUDE_REVIEWER_SETTINGS),
      '--no-session-persistence',
      '--disable-slash-commands',
      ...(model ? ['--model', model] : [])
    ],
    { cwd, input: prompt, timeoutMs: 20 * 60_000 }
  )
  return claudeReply(r)
}

/** A plugin-owned Pi extension: Pi has no built-in read boundary, so enforce one before every tool call. */
function piBoundaryExtension(): string {
  return String.raw`import path from 'node:path'
import { realpath } from 'node:fs/promises'

const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls'])
const SECRET_PARTS = new Set(${JSON.stringify([...SECRET_PARTS])})
const SECRET_NAME = /${SECRET_NAME.source}/i
const PRIVATE_KEY = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/
const GREP_OUTPUT_PATH = /^(.+?)[:\-]\d+[:\-] /

const inside = (root, target) => {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}
const canonical = async (file) => {
  try {
    return await realpath(file)
  } catch {
    try {
      return path.join(await realpath(path.dirname(file)), path.basename(file))
    } catch {
      return path.resolve(file)
    }
  }
}
const secretPath = (file) => {
  const parts = file.split(/[\\/]/).filter(Boolean)
  const base = (parts.at(-1) ?? '').toLowerCase()
  return SECRET_NAME.test(base) || parts.some((part) => SECRET_PARTS.has(part.toLowerCase()))
}
const textOf = (content) => (Array.isArray(content) ? content.map((part) => (part?.type === 'text' ? part.text : '')).join('\n') : '')
const grepSecret = (text) =>
  text.split('\n').some((line) => {
    const file = GREP_OUTPUT_PATH.exec(line)?.[1]
    return typeof file === 'string' && secretPath(file)
  })

export default function reviewLoopBoundary(pi) {
  pi.on('tool_call', async (event, ctx) => {
    if (!READ_TOOLS.has(event.toolName)) return { block: true, reason: 'Review Loop allows only read, grep, find and ls' }
    const root = await canonical(ctx.cwd)
    const requested = typeof event.input?.path === 'string' && event.input.path ? event.input.path : ctx.cwd
    const target = await canonical(path.resolve(ctx.cwd, requested))
    if (!inside(root, target)) return { block: true, reason: 'Review Loop confines reads to the reviewed workspace' }
    if (secretPath(target)) return { block: true, reason: 'Review Loop does not let the reviewer read credential files' }
    return undefined
  })

  pi.on('tool_result', (event) => {
    if (event.toolName !== 'grep' && event.toolName !== 'read') return undefined
    const text = textOf(event.content)
    if (!PRIVATE_KEY.test(text) && !(event.toolName === 'grep' && grepSecret(text))) return undefined
    return {
      content: [{ type: 'text', text: 'Review Loop blocked tool output that contained credential material.' }],
      isError: true
    }
  })
}
`
}

async function askPi(cwd: string, prompt: string, model: string): Promise<string> {
  return temporary({ 'review-loop-boundary.ts': piBoundaryExtension() }, async (dir) => {
    const r = await exec.run(
      'pi',
      [
        '--print',
        '--tools',
        'read,grep,find,ls',
        '--no-session',
        '--no-mcp',
        // Discovery stays off; the explicit plugin-owned boundary extension still loads.
        '--no-extensions',
        '--extension',
        join(dir, 'review-loop-boundary.ts'),
        '--no-skills',
        '--no-prompt-templates',
        '--no-context-files',
        ...(model ? ['--model', model] : [])
      ],
      { cwd, input: prompt, timeoutMs: 20 * 60_000 }
    )
    return textReply('pi', r)
  })
}

// OpenCode grep permissions name the regex rather than the search path, so grep cannot be
// confined away from credential files. These read rules cover the credential shapes the reviewer
// is most often prompt-injected to collect; `*` matches zero or more characters, across directories.
const OPENCODE_SECRET_RESOURCES = [
  '*.env',
  '*.env.*',
  '*.envrc',
  '*id_rsa*',
  '*id_dsa*',
  '*id_ecdsa*',
  '*id_ed25519*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.netrc',
  '*.git-credentials',
  '*.npmrc',
  '*.pypirc',
  '*.pgpass',
  '*.aws/*',
  '*.ssh/*',
  '*.gnupg/*',
  '*.kube/*',
  '*.docker/*'
]

export const OPENCODE_REVIEWER_CONFIG = {
  share: 'disabled',
  // Plugin arrays compose low-to-high precedence: remove every plugin, then keep OpenCode's own builtin namespace.
  plugins: ['-*', 'opencode.*'],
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
        { action: 'list', resource: '*', effect: 'allow' },
        // Credential files are not review input. These denies intentionally follow the broad read allow:
        // OpenCode permission rules are ordered and the last match wins. Grep is not allowed at all
        // because its permission resource is the regex, not the files it searches.
        ...OPENCODE_SECRET_RESOURCES.map((resource) => ({ action: 'read', resource, effect: 'deny' })),
        { action: 'external_directory', resource: '*', effect: 'deny' }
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

export function agyReviewerSettings(shadow: string) {
  return {
    agentMode: '',
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    permissions: {
      // A directory target covers what is under it; outside paths have no allow rule and non-workspace access is off.
      allow: [`read_file(${shadow})`],
      deny: ['write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)', 'unsandboxed(*)']
    }
  }
}

async function askAgy(cwd: string, prompt: string, model: string): Promise<string> {
  return temporary({}, async (dir) => {
    const shadow = await shadowWorkspace(cwd, dir)
    const r = await exec.run(
      'agy',
      [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--disable-slash-commands',
        '--settings',
        JSON.stringify(agyReviewerSettings(shadow)),
        ...(model ? ['--model', model] : [])
      ],
      {
        cwd: shadow,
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
  // Tool removal is stronger than a permission decision: even a read-only approval path cannot
  // revive mutation, shell execution, or network egress tools in current Devin versions.
  disabled_tools: ['exec', 'edit', 'write', 'apply_patch', 'notebook_edit', 'webfetch', 'web_search'],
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
      'webfetch',
      'run_subagent',
      'read_subagent',
      'mcp__*',
      'web_search',
      'Read(**/.env*)',
      'Read(**/id_rsa*)',
      'Read(**/id_dsa*)',
      'Read(**/id_ecdsa*)',
      'Read(**/id_ed25519*)',
      'Read(**/*.pem)',
      'Read(**/*.key)',
      'Read(**/*.p12)',
      'Read(**/*.pfx)',
      'Read(~/.ssh/**)',
      'Read(~/.aws/**)',
      'Read(~/.gnupg/**)',
      'Read(~/.kube/**)',
      'Read(~/.docker/**)',
      'Read(~/.config/gh/**)',
      'Read(~/.config/glab/**)',
      'Read(~/.config/devin/**)',
      'Read(~/.pi/agent/**)',
      'Read(~/.claude/**)',
      'Read(~/.claude.json)',
      'Read(~/.config/opencode/**)',
      'Read(~/.config/gcloud/**)',
      'Read(~/.config/antigravity/**)',
      'Read(~/.codex/**)',
      'Read(~/.gemini/**)',
      'Read(~/.cursor/**)',
      'Read(~/.zshrc)',
      'Read(~/.zprofile)',
      'Read(~/.bashrc)',
      'Read(~/.bash_profile)',
      'Read(~/.profile)',
      'Read(~/.zsh_history)',
      'Read(~/.bash_history)',
      'Read(~/.netrc)',
      'Read(~/.git-credentials)',
      'Read(~/.npmrc)',
      'Read(~/.pypirc)',
      'Read(~/.pgpass)',
      'Read(/proc/**)',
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
