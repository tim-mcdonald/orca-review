// Headless reviewer backends. The review contract is agent-independent; each adapter owns only
// invocation, read-only restriction and output decoding for one CLI.
import { constants, createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { exec, firstLine, type RunResult } from './git'
import { SECRET_GLOBS, SECRET_NAME, SECRET_PARTS, credentialPath } from './sensitive'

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

// Generated or vendored trees: large, not review input, and the usual cause of oversized mirrors.
// Never source at any depth, versus top-level only: src/build or a Go vendor/ dir must stay readable.
const SHADOW_SKIP_ANYWHERE = new Set(['node_modules', '__pycache__', '.venv', '.terraform'])
const SHADOW_SKIP_ROOT = new Set(['dist', 'build', '.next', 'target', 'vendor', '.cache', 'coverage'])
export const shadowLimits = { files: 20_000, bytes: 200 * 1024 * 1024 }
const TEMP_PREFIX = 'review-loop-agent-'
export const staleMs = { value: 6 * 60 * 60_000 }

/** Removes temp directories left by a worker that died before its cleanup ran. */
export async function sweepStale(): Promise<void> {
  const root = tmpdir()
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (!name.startsWith(TEMP_PREFIX)) continue
    const dir = join(root, name)
    const info = await stat(dir).catch(() => undefined)
    if (info && Date.now() - info.mtimeMs > staleMs.value) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * A same-content directory outside the repository, so agents cannot discover project hooks or config.
 * It is a filtered mirror rather than a tree of symlinks: a link in the repository must not become
 * a read path outside the workspace, and credential files are absent rather than merely denied.
 * Generated trees are skipped and total size is capped so a large repository fails fast and clearly.
 */
export async function shadowWorkspace(cwd: string, parent: string): Promise<string> {
  const shadow = join(parent, 'workspace')
  await mkdir(shadow)
  let files = 0
  let bytes = 0
  const mirror = async (source: string, target: string, parts: readonly string[]): Promise<void> => {
    const name = (parts.at(-1) ?? '').toLowerCase()
    // Agent config is discovered at the repository root only.
    if (credentialPath(parts.join('/')) || SHADOW_SKIP_ANYWHERE.has(name) || (parts.length === 1 && SHADOW_SKIP_ROOT.has(name)) || (parts.length === 1 && WORKSPACE_CUSTOMIZATIONS.has(name))) return
    const info = await lstat(source).catch(() => undefined)
    if (info?.isDirectory()) {
      await mkdir(target, { recursive: true })
      for (const entry of await readdir(source)) await mirror(join(source, entry), join(target, entry), [...parts, entry])
    } else if (info?.isFile()) {
      // O_NOFOLLOW (absent on Windows, hence the re-lstat below) stops a file swapped for a link after lstat.
      const handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => undefined)
      if (!handle) return
      try {
        const opened = await handle.stat()
        if (!opened.isFile()) return
        if (++files > shadowLimits.files || (bytes += opened.size) > shadowLimits.bytes)
          throw new Error(
            `Workspace is too large to mirror for this reviewer (limit ${shadowLimits.files} files / ${shadowLimits.bytes / 1024 / 1024} MB); use claude or a terminal reviewer`
          )
        await pipeline(handle.createReadStream({ autoClose: false }), createWriteStream(target))
      } finally {
        await handle.close().catch(() => undefined)
      }
      const after = await lstat(source).catch(() => undefined)
      if (!after?.isFile()) await rm(target, { force: true })
    }
    // Every symlink, socket, fifo and device is left out.
  }
  for (const name of await readdir(cwd)) await mirror(join(cwd, name), join(shadow, name), [name])
  // macOS and some Linux layouts reach temp directories through links; give the CLI's permission
  // matcher and the child process the same canonical spelling.
  return realpath(shadow)
}

async function temporary<T>(files: Record<string, string>, run: (dir: string) => Promise<T>): Promise<T> {
  await sweepStale()
  const dir = await mkdtemp(join(tmpdir(), TEMP_PREFIX))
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
// Claude path rules are case-sensitive, so every letter becomes a [xX] class (gitignore syntax).
const caseless = (text: string): string => text.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`)
const CLAUDE_SECRET_DENIES = [
  ...SECRET_GLOBS.map((glob) => `Read(${caseless(glob)})`),
  ...[...SECRET_PARTS].map((part) => `Read(**/${caseless(part)}/**)`)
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

let restrictedSupport: Promise<boolean> | undefined
/** Older Claude releases lack --restricted and reject it; probe once and fall back to the settings-source path. */
export const claudeSupportsRestricted = (): Promise<boolean> =>
  (restrictedSupport ??= exec
    .run('claude', ['--help'], { timeoutMs: 30_000 })
    .then((h) => h.stdout.includes('--restricted'))
    .catch(() => false))
export const resetClaudeProbe = (): void => {
  restrictedSupport = undefined
}

async function askClaude(cwd: string, prompt: string, model: string): Promise<string> {
  const restricted = await claudeSupportsRestricted()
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
      // the explicit settings below still load. Older versions get the equivalent allow list and sources.
      ...(restricted ? ['--restricted'] : ['--allowedTools', READ_ONLY_TOOLS, '--setting-sources', 'user']),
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

// grep is not offered: its output cannot be confined away from credential files.
const READ_TOOLS = new Set(['read', 'find', 'ls'])
const SECRET_PARTS = new Set(${JSON.stringify([...SECRET_PARTS])})
const SECRET_NAME = /${SECRET_NAME.source}/i
const PRIVATE_KEY = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/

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

export default function reviewLoopBoundary(pi) {
  pi.on('tool_call', async (event, ctx) => {
    if (!READ_TOOLS.has(event.toolName)) return { block: true, reason: 'Review Loop allows only read, find and ls' }
    const root = await canonical(ctx.cwd)
    const requested = typeof event.input?.path === 'string' && event.input.path ? event.input.path : ctx.cwd
    // Pi expands '~' and strips a leading '@' itself, so path.resolve would judge a different file.
    if (/^[~@]/.test(requested) || requested.includes('\0')) return { block: true, reason: 'Review Loop confines reads to the reviewed workspace' }
    const target = await canonical(path.resolve(ctx.cwd, requested))
    if (!inside(root, target)) return { block: true, reason: 'Review Loop confines reads to the reviewed workspace' }
    if (secretPath(target)) return { block: true, reason: 'Review Loop does not let the reviewer read credential files' }
    return undefined
  })

  pi.on('tool_result', (event) => {
    if (event.toolName !== 'read') return undefined
    if (!PRIVATE_KEY.test(textOf(event.content))) return undefined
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
        'read,find,ls',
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
  ...SECRET_GLOBS.map((glob) => (glob.startsWith('*') ? glob : `*${glob}`)),
  ...[...SECRET_PARTS].map((part) => `*${part}/*`)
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

async function askAgy(cwd: string, prompt: string, model: string, mirror?: string): Promise<string> {
  return temporary({}, async (dir) => {
    const shadow = mirror ?? (await shadowWorkspace(cwd, dir))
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

// Devin's read permission is a blocklist over a real home directory (see UNCONFINED_REVIEWERS in protocol.ts).
const DEVIN_HOME_DENIES = [
  '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure', '.terraform.d', '.pi', '.claude', '.local/share/opencode',
  '.config/op', '.config/gh', '.config/glab', '.config/gcloud', '.config/opencode',
  'Library/Keychains', 'AppData/Roaming', 'AppData/Local/Google'
]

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
      ...SECRET_GLOBS.map((glob) => `Read(**/${glob})`),
      ...[...SECRET_PARTS].map((part) => `Read(**/${part}/**)`),
      ...DEVIN_HOME_DENIES.map((dir) => `Read(~/${dir}/**)`),
      'Read(~/.config/devin/**)',
      'Read(~/.claude.json)',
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

async function askDevin(cwd: string, prompt: string, model: string, mirror?: string): Promise<string> {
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
        { cwd: mirror ?? (await shadowWorkspace(cwd, dir)), timeoutMs: 20 * 60_000 }
      )
      return textReply('devin', r)
    }
  )
}

/**
 * Builds the filtered mirror once for a multi-call review (agy and devin only; others get undefined)
 * and removes it after. Pass it to askReviewer so each call reuses it instead of copying the workspace.
 */
export async function withReviewerMirror<T>(cwd: string, agent: string, run: (mirror?: string) => Promise<T>): Promise<T> {
  const kind = reviewerAgent(agent)
  if (kind !== 'agy' && kind !== 'devin') return run()
  return temporary({}, async (dir) => run(await shadowWorkspace(cwd, dir)))
}

/** Asks the configured reviewer, headless and read-only, in the workspace (or in `mirror`, see withReviewerMirror). */
export async function askReviewer(cwd: string, prompt: string, model: string, agent = 'claude', mirror?: string): Promise<string> {
  switch (reviewerAgent(agent)) {
    case 'claude':
      return askClaude(cwd, prompt, model)
    case 'pi':
      return askPi(cwd, prompt, model)
    case 'opencode':
      return askOpencode(cwd, prompt, model)
    case 'agy':
      return askAgy(cwd, prompt, model, mirror)
    case 'devin':
      return askDevin(cwd, prompt, model, mirror)
  }
}
