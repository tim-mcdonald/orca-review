// The commands the worker runs: git for the diff, and the reviewer agent.
import { spawn } from 'node:child_process'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { REVIEW_DIR } from './protocol'

export type RunResult = { code: number; stdout: string; stderr: string }
export type RunOptions = { cwd?: string; input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }

const MAX_OUTPUT = 32 * 1024 * 1024

function spawnRun(cmd: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let stopped = ''
    const stop = (why: string) => {
      stopped = why
      child.kill('SIGKILL')
    }
    const timer = setTimeout(() => stop('timed out'), options.timeoutMs ?? 60_000)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
      if (stdout.length > MAX_OUTPUT) stop('printed too much')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-8000)
    })
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      fail(new Error(e.code === 'ENOENT' ? `${cmd} is not installed or not on PATH` : e.message))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (stopped) fail(new Error(`${cmd} ${stopped}`))
      else done({ code: code ?? 1, stdout, stderr })
    })
    // A command that exits before reading its input must not crash the worker with EPIPE.
    child.stdin.on('error', () => undefined)
    child.stdin.end(options.input ?? '')
  })
}

let loginPath: Promise<string> | undefined
/**
 * Orca started from Finder has a short PATH, so git from Homebrew or claude in ~/.local/bin is
 * missing: ask the person's shell once for the PATH their terminal has.
 * shortcut: POSIX shells only; on Windows the worker's own PATH is used.
 */
function terminalPath(): Promise<string> {
  const own = process.env.PATH ?? ''
  loginPath ??=
    process.platform === 'win32'
      ? Promise.resolve(own)
      : spawnRun(process.env.SHELL || '/bin/sh', ['-ilc', 'printf "<path>%s</path>" "$PATH"'], {
          timeoutMs: 10_000
        }).then(
          // Markers: an interactive shell's startup files may print around the answer.
          (r) => [/<path>(.*)<\/path>/s.exec(r.stdout)?.[1], own].filter(Boolean).join(':'),
          () => own
        )
  return loginPath
}

/** Replaceable so tests can stand in for the reviewer agent. */
export const exec = {
  run: async (cmd: string, args: string[], options: RunOptions = {}): Promise<RunResult> =>
    spawnRun(cmd, args, { ...options, env: { ...process.env, PATH: await terminalPath() } })
}

const firstLine = (s: string): string => s.trim().split('\n')[0] ?? ''

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await exec.run('git', ['-c', 'core.quotepath=off', ...args], { cwd })
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${firstLine(r.stderr) || `exit ${r.code}`}`)
  return r.stdout
}

const resolves = async (cwd: string, ref: string): Promise<boolean> =>
  (await exec.run('git', ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { cwd })).code === 0

/** `prefer`: the branch the pull request merges into, used when the person set none and it is here. */
async function baseRef(cwd: string, setting: string, prefer?: string): Promise<string> {
  if (setting) {
    // A leading dash would be read by git as an option.
    if (setting.startsWith('-') || !(await resolves(cwd, setting)))
      throw new Error(`Base branch "${setting}" was not found in this repository`)
    return setting
  }
  const head = await exec.run('git', ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], { cwd })
  for (const ref of [prefer, head.stdout.trim(), 'origin/main', 'origin/master', 'main', 'master'])
    if (ref && (await resolves(cwd, ref))) return ref
  throw new Error('No base branch found: set one in Settings, Plugins, Review Loop')
}

// The parser reads a/ and b/ paths: a person's diff.noprefix or diff.mnemonicPrefix must not change them.
const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/']

export type Collected = {
  branch: string
  base: string
  baseSha: string
  headSha: string
  dirty: boolean
  patch: string
}

/** The workspace's changes against where its branch left the base: commits, uncommitted and new files. */
export async function collectDiff(cwd: string, baseSetting: string, prefer?: string): Promise<Collected> {
  const branch = (await git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).trim()
  const headSha = (await git(cwd, 'rev-parse', 'HEAD')).trim()
  const base = await baseRef(cwd, baseSetting, prefer)
  const baseSha = (await git(cwd, 'merge-base', 'HEAD', base)).trim()
  let patch = await git(cwd, 'diff', ...DIFF_FLAGS, '--no-textconv', '-M', baseSha, '--')
  const untracked = (await git(cwd, 'ls-files', '--others', '--exclude-standard', '-z'))
    .split('\0')
    .filter((p) => p && !p.startsWith('.orca/'))
    // shortcut: the first 200 new files; more than that is not a change a person reviews.
    .slice(0, 200)
  for (const path of untracked) {
    // --no-index exits 1 when the files differ, which they always do here.
    // A file whose diff is too big or too slow is left out; it must not fail the whole review.
    const r = await exec
      .run('git', ['-c', 'core.quotepath=off', 'diff', ...DIFF_FLAGS, '--no-index', '--', '/dev/null', path], { cwd })
      .catch(() => null)
    if (r) patch += r.stdout
  }
  const dirty = (await git(cwd, 'status', '--porcelain')).trim() !== ''
  return { branch, base, baseSha, headSha, dirty, patch }
}

export const headOf = async (cwd: string): Promise<string> => (await git(cwd, 'rev-parse', 'HEAD')).trim()

/** A file as the base branch has it; never the reviewed branch's possibly hostile replacement. */
export async function baseFile(cwd: string, base: string, path: string, max = 20_000): Promise<string> {
  const r = await exec.run('git', ['show', `${base}:${path}`], { cwd, timeoutMs: 10_000 }).catch(() => null)
  return r?.code === 0 ? r.stdout.slice(0, max) : ''
}

/** The shared git directory, stable across worktrees of one repository. */
export async function commonGitDir(cwd: string): Promise<string> {
  const dir = (await git(cwd, 'rev-parse', '--git-common-dir')).trim()
  return resolve(cwd, dir)
}

/** Keeps the review folder out of `git status` without touching the repository's .gitignore. */
export async function hideReviewDir(cwd: string): Promise<void> {
  const file = resolve(cwd, (await git(cwd, 'rev-parse', '--git-path', 'info/exclude')).trim())
  const entry = `${REVIEW_DIR}/`
  const current = await readFile(file, 'utf8').catch(() => '')
  if (current.split('\n').includes(entry)) return
  await mkdir(dirname(file), { recursive: true })
  await appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}${entry}\n`)
}

const READ_ONLY_TOOLS = 'Read,Grep,Glob'

/**
 * Asks Claude Code, headless and read-only, in the workspace: file tools only, no shell, no MCP
 * servers, no hooks or project settings, no saved session. Resolves with its reply text.
 * shortcut: Claude Code only; add other agents' read-only command lines here when wanted.
 */
export async function askReviewer(cwd: string, prompt: string, model: string): Promise<string> {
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
    throw new Error(
      `claude failed: ${firstLine(typeof reply.result === 'string' ? reply.result : r.stderr) || `exit ${r.code}`}`
    )
  return reply.result
}
