// Headless reviewer backends. The review contract is agent-independent; each adapter owns only
// invocation, read-only restriction and output decoding for one CLI.
import { randomBytes } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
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

// Rename publishes a complete file: a reviewer starting mid-write must never read half a hook.
async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(tmp, text, { encoding: 'utf8', flag: 'wx' })
    await rename(tmp, file)
  } catch (e) {
    await rm(tmp, { force: true })
    throw e
  }
}

// agy and devin enforce read-only confinement with a POSIX shell PreToolUse hook; where it
// cannot run, both CLIs fail open and silently restore the tool surface it removes.
function posixHookRequired(agent: string): void {
  if (process.platform !== 'win32') return
  throw new Error(`${agent} reviewer needs a POSIX shell hook for read-only and network confinement, which cannot run on Windows; choose pi, opencode, claude or terminal:<agent> instead`)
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
/** Older Claude releases lack --restricted; the reviewer refuses them rather than silently widening the tool surface. */
export const claudeSupportsRestricted = (): Promise<boolean> =>
  (restrictedSupport ??= exec
    .run('claude', ['--help'], { timeoutMs: 30_000 })
    .then((h) => h.stdout.includes('--restricted'))
    .catch(() => false))
export const resetClaudeProbe = (): void => {
  restrictedSupport = undefined
}

async function askClaude(cwd: string, prompt: string, model: string): Promise<string> {
  // --restricted (Claude Code 2.1.248+) is the confinement boundary: without it the
  // allowedTools/settings-sources fallback cannot keep user and project config out.
  if (!(await claudeSupportsRestricted()))
    throw new Error('claude reviewer requires Claude Code 2.1.248 or newer (--restricted); upgrade claude or choose another reviewer agent')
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
      // the explicit settings below still load.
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

async function askOpencode(cwd: string, prompt: string, model: string, mirror?: string): Promise<string> {
  return temporary({}, async (dir) => {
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
        // A repository symlink must not become a read path outside the workspace, so the
        // reviewer runs in the same filtered mirror as agy and devin.
        cwd: mirror ?? (await shadowWorkspace(cwd, dir)),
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
  })
}

export function agyReviewerSettings(shadow: string) {
  return {
    agentMode: '',
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    permissions: {
      // A directory target covers what is under it; outside paths have no allow rule and non-workspace access is off.
      allow: [`read_file(${shadow})`],
      deny: ['write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)', 'unsandboxed(*)']
    }
  }
}

// POSIX awk is part of the same shell baseline as the hook itself. This tokenizer keeps
// JSON strings opaque while preserving enough structure to read one exact object path;
// unlike a grep for adjacent keys, neither field order nor lookalike keys inside arguments can
// change the answer, and duplicate or malformed input yields no name so the caller denies.
const HOOK_JSON_KEY_EXTRACT = String.raw`json_key() {
  awk -v outer="$1" -v keyname="$2" '
function unquote(t) {
  return substr(t, 2, length(t) - 2)
}
function stringok(t) {
  return t ~ stringpat
}
function scalarok(t) {
  return t == "true" || t == "false" || t == "null" || t ~ /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/
}
function parse_value(path,  t) {
  if (ti > nt) {
    bad = 1
    return
  }
  t = tok[ti++]
  if (t == "{") {
    parse_object(path)
    return
  }
  if (t == "[") {
    parse_array(path)
    return
  }
  if (substr(t, 1, 1) == "\"") {
    if (!stringok(t)) {
      bad = 1
      return
    }
    if (path == want) {
      found++
      value = unquote(t)
    }
    return
  }
  if (!scalarok(t)) bad = 1
}
function parse_object(path,  key,child) {
  if (ti <= nt && tok[ti] == "}") {
    ti++
    return
  }
  while (!bad) {
    if (ti > nt || substr(tok[ti], 1, 1) != "\"" || !stringok(tok[ti])) {
      bad = 1
      return
    }
    key = unquote(tok[ti++])
    if (ti > nt || tok[ti++] != ":") {
      bad = 1
      return
    }
    child = path == "" ? key : path "\n" key
    parse_value(child)
    if (bad || ti > nt) {
      bad = 1
      return
    }
    if (tok[ti] == ",") {
      ti++
    } else if (tok[ti] == "}") {
      ti++
      return
    } else {
      bad = 1
      return
    }
  }
}
function parse_array(path) {
  if (ti <= nt && tok[ti] == "]") {
    ti++
    return
  }
  while (!bad) {
    parse_value(path "\n[]")
    if (bad || ti > nt) {
      bad = 1
      return
    }
    if (tok[ti] == ",") {
      ti++
    } else if (tok[ti] == "]") {
      ti++
      return
    } else {
      bad = 1
      return
    }
  }
}
BEGIN {
  stringpat = "^\"([^\"\\\\[:cntrl:]]|\\\\([\"\\\\/bfnrt]|u[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]))*\"$"
  want = outer == "" ? keyname : outer "\n" keyname
}
{
  s = s $0 "\n"
}
END {
  gsub(/("([^"\\[:cntrl:]]|\\.)*"|[][{},:])/, "\n&\n", s)
  np = split(s, pieces, "\n")
  for (p = 1; p <= np; p++) {
    line = pieces[p]
    sub(/^[ \t\r]+/, "", line)
    sub(/[ \t\r]+$/, "", line)
    if (line != "") tok[++nt] = line
  }
  ti = 1
  found = 0
  bad = 0
  parse_value("")
  if (bad || ti <= nt || found != 1) exit 1
  print value
}
'
}
`

// agy's permission engine covers only eight actions; web search, URL reads, image
// generation, workflows, scheduling, subagents, browser and MCP-resource tools have
// no permission action at all, so permissions alone cannot confine them. A workspace
// PreToolUse hook is the positive allowlist: it sees every tool call (plugins and
// subagents included), denies anything not explicitly read-only, and fails closed
// when the payload cannot be parsed. Allowed tools still pass through the permission
// rules above, so read_file stays confined to the mirror. Workspace hooks fail open
// if the command itself cannot run, which is why the permission denies remain.
export const AGY_REVIEWER_HOOK = String.raw`#!/bin/sh
payload=$(cat)
${HOOK_JSON_KEY_EXTRACT}
# The exact nested tool name, independent of protojson field order; anything
# unparsable or ambiguous leaves name empty and falls through to deny.
name=$(printf '%s' "$payload" | json_key 'toolCall' 'name')
case "$name" in
  read_file|view_file|code_search|list_dir|list_directory|find_file|find_by_name|grep_search|search_directory|finish|wait|wait_5_seconds|update_steps)
    exit 0 ;;
  *)
    printf '%s\n' '{"decision":"deny","reason":"Review Loop reviewer is read-only"}' ;;
esac
`

// The hook command quotes its script path for sh; a quote in the path would break the gate
// open, so refuse it instead of discovering a malformed command after the reviewer started.
function hookCommand(script: string): string {
  if (script.includes(`'`)) throw new Error(`reviewer hook path ${script} must not contain a single quote`)
  return `/bin/sh '${script}'`
}

function agyReviewerHooks(shadow: string): string {
  return JSON.stringify({
    reviewloop: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: hookCommand(join(shadow, '.agents', 'reviewloop-hook.sh')), timeout: 5 }]
        }
      ]
    }
  })
}

async function askAgy(cwd: string, prompt: string, model: string, mirror?: string): Promise<string> {
  posixHookRequired('agy')
  return temporary({}, async (dir) => {
    const shadow = mirror ?? (await shadowWorkspace(cwd, dir))
    // The mirror excludes the repository's own .agents; ours is written fresh so only
    // the read-only gate below is discovered. Parallel review parts share the mirror,
    // so each file is renamed into place atomically.
    await mkdir(join(shadow, '.agents'), { recursive: true })
    await writeAtomic(join(shadow, '.agents', 'hooks.json'), agyReviewerHooks(shadow))
    await writeAtomic(join(shadow, '.agents', 'reviewloop-hook.sh'), AGY_REVIEWER_HOOK)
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
  '.local/share/devin',
  '.config/op', '.config/gh', '.config/glab', '.config/gcloud', '.config/opencode',
  'Library/Keychains', 'AppData/Roaming', 'AppData/Local/Google'
]

// disabled_tools only covers part of the surface: the MCP meta-tools, skill and
// read_page_content ignore it, so a PreToolUse hook default-denies every tool that is
// not explicitly read-only. Silent exit keeps the normal permission rules as a second
// layer for the allowed names.
export const DEVIN_REVIEWER_HOOK = String.raw`#!/bin/sh
payload=$(cat)
${HOOK_JSON_KEY_EXTRACT}
# The exact top-level tool name, independent of field order and adjacency; anything
# unparsable or ambiguous leaves name empty and falls through to block.
name=$(printf '%s' "$payload" | json_key '' 'tool_name')
case "$name" in
  read|grep|glob|find_file_by_name|list|ls|notebook_read|todo_write)
    exit 0 ;;
  *)
    printf '%s\n' '{"decision":"block","reason":"Review Loop reviewer is read-only"}' ;;
esac
`

const DEVIN_REVIEWER_CONFIG = {
  permission_mode: 'normal',
  subagents_enabled: false,
  // Tool removal is stronger than a permission decision: even a read-only approval path cannot
  // revive mutation, shell execution, or network egress tools in current Devin versions. Names the
  // current version does not know are ignored silently; the hook below covers those.
  disabled_tools: [
    'exec', 'edit', 'write', 'apply_patch', 'notebook_edit', 'webfetch', 'web_search',
    'read_page_content', 'browser_preview', 'close_browser_preview', 'ask_user_question',
    'request_scope', 'add_workspace_directory', 'get_output', 'write_to_process', 'kill_shell',
    'skill', 'mcp_call_tool', 'mcp_list_servers', 'mcp_list_tools', 'mcp_read_resource'
  ],
  read_config_from: {
    agents_standard: false,
    cursor: false,
    windsurf: false,
    claude: false,
    copilot: false,
    codex: false,
    kiro: false,
    opencode: false,
    zed: false,
    // Devin Cloud MCP servers and personal plugins stay out of reviewer sessions.
    cloud: false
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

function devinReviewerConfig(hook: string) {
  return {
    ...DEVIN_REVIEWER_CONFIG,
    hooks: {
      PreToolUse: [
        {
          matcher: '',
          hooks: [{ type: 'command', command: hookCommand(hook), timeout: 5 }]
        }
      ]
    }
  }
}

async function askDevin(cwd: string, prompt: string, model: string, mirror?: string): Promise<string> {
  posixHookRequired('devin')
  return temporary({ 'prompt.txt': prompt }, async (dir) => {
    const hook = join(dir, 'reviewloop-hook.sh')
    await writeFile(hook, DEVIN_REVIEWER_HOOK, 'utf8')
    const config = join(dir, 'config.json')
    await writeFile(config, JSON.stringify(devinReviewerConfig(hook)), 'utf8')
    const r = await exec.run(
      'devin',
      [
        '--print',
        '--prompt-file',
        join(dir, 'prompt.txt'),
        '--config',
        config,
        '--permission-mode',
        'normal',
        '--respect-workspace-trust',
        'false',
        ...(model ? ['--model', model] : [])
      ],
      { cwd: mirror ?? (await shadowWorkspace(cwd, dir)), timeoutMs: 20 * 60_000 }
    )
    return textReply('devin', r)
  })
}

/**
 * Builds the filtered mirror once for a multi-call review (agy, devin and opencode only;
 * others get undefined) and removes it after. Pass it to askReviewer so each call reuses
 * it instead of copying the workspace.
 */
export async function withReviewerMirror<T>(cwd: string, agent: string, run: (mirror?: string) => Promise<T>): Promise<T> {
  const kind = reviewerAgent(agent)
  if (kind !== 'agy' && kind !== 'devin' && kind !== 'opencode') return run()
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
      return askOpencode(cwd, prompt, model, mirror)
    case 'agy':
      return askAgy(cwd, prompt, model, mirror)
    case 'devin':
      return askDevin(cwd, prompt, model, mirror)
  }
}
