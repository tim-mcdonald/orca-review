// The commands the worker runs: git for the diff, and the reviewer agent.
import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { appendFile, lstat, mkdir, readFile, readlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { LOCKFILE, MAX_CHANGED_LINES } from './diff'
import { REVIEW_DIR, type FileDiff } from './protocol'
import { CREDENTIAL_REASON, credentialPath } from './sensitive'

export type RunResult = { code: number; stdout: string; stderr: string }
export type RunOptions = { cwd?: string; input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }

const MAX_OUTPUT = 32 * 1024 * 1024

function spawnRun(cmd: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((done, fail) => {
    // Its own process group on POSIX: a timeout or output cap must stop commands the child spawned,
    // not leave them holding its pipes or running the rest of a verification command.
    const child = spawn(cmd, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    let stdout = ''
    let stderrFull = ''
    let stderrHead = ''
    let stderrTail = ''
    let stderrOverflow = false
    let stopped = ''
    const stop = (why: string) => {
      stopped = why
      if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
        killer.on('error', () => child.kill('SIGKILL'))
      } else if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      } else child.kill('SIGKILL')
    }
    const timer = setTimeout(() => stop('timed out'), options.timeoutMs ?? 60_000)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
      if (stdout.length > MAX_OUTPUT) stop('printed too much')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      if (!stderrOverflow) {
        stderrFull += text
        if (stderrFull.length > 8000) {
          stderrOverflow = true
          stderrHead = stderrFull.slice(0, 4000)
          stderrTail = stderrFull.slice(-4000)
        }
      } else stderrTail = (stderrTail + text).slice(-4000)
    })
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      fail(new Error(e.code === 'ENOENT' ? `${cmd} is not installed or not on PATH` : e.message))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (stopped) fail(new Error(`${cmd} ${stopped}`))
      else done({ code: code ?? 1, stdout, stderr: stderrOverflow ? `${stderrHead}\n…\n${stderrTail}` : stderrFull })
    })
    // A command that exits before reading its input must not crash the worker with EPIPE.
    child.stdin.on('error', () => undefined)
    child.stdin.end(options.input ?? '')
  })
}

let loginPath: Promise<string> | undefined
/**
 * Orca started from Finder has a short PATH, so git from Homebrew or a reviewer CLI in ~/.local/bin is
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
    spawnRun(cmd, args, {
      ...options,
      env: { ...process.env, ...options.env, PATH: await terminalPath() }
    })
}

export const firstLine = (s: string): string => s.trim().split('\n')[0] ?? ''

/** Orca's own CLI: where Orca says it is, else inside the macOS app the worker runs in, else on PATH. */
export const ORCA = process.env.ORCA_CLI_BIN_DIR
  ? join(process.env.ORCA_CLI_BIN_DIR, 'orca')
  : process.platform === 'darwin' && process.execPath.includes('.app/')
    ? `${process.execPath.split('.app/')[0]}.app/Contents/Resources/bin/orca`
    : 'orca'

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await exec.run('git', ['-c', 'core.quotepath=off', ...args], { cwd })
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${firstLine(r.stderr) || `exit ${r.code}`}`)
  return r.stdout
}

const resolves = async (cwd: string, ref: string): Promise<boolean> =>
  (await exec.run('git', ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { cwd })).code === 0

/** A leading dash would be read by git as an option; a forge or a config file can name any string. */
const safeRef = (ref: string | undefined): boolean => !!ref && !ref.startsWith('-') && !/[\0\r\n]/.test(ref)

/** `prefer`: the branch the pull request merges into, used when the person set none and it is here. */
async function baseRef(cwd: string, setting: string, prefer?: string): Promise<string> {
  if (setting) {
    if (!safeRef(setting) || !(await resolves(cwd, setting)))
      throw new Error(`Base branch "${setting}" was not found in this repository`)
    return setting
  }
  const head = await exec.run('git', ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], { cwd })
  for (const ref of [prefer, head.stdout.trim(), 'origin/main', 'origin/master', 'main', 'master'])
    if (safeRef(ref) && (await resolves(cwd, ref as string))) return ref as string
  throw new Error('No base branch found: set one in Settings, Plugins, Review Loop')
}

// The parser reads a/ and b/ paths: a person's diff.noprefix or diff.mnemonicPrefix must not change them.
const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/']

type TrackedChange = {
  path: string
  from?: string
  status: FileDiff['status']
  adds: number
  dels: number
  /** Numstat showed `- -`: git treats the file as binary for diffing, by content or by attribute. */
  binary?: boolean
}

export type Collected = {
  branch: string
  base: string
  baseSha: string
  headSha: string
  dirty: boolean
  patch: string
  /** Files deliberately or necessarily left out of `patch`, already classified for the review. */
  excluded: FileDiff[]
}

const number = (text: string): number => (/^\d+$/.test(text) ? Number(text) : 0)

export function parseNameStatus(raw: string): TrackedChange[] {
  const parts = raw.split('\0')
  if (parts.at(-1) === '') parts.pop()
  const out: TrackedChange[] = []
  for (let i = 0; i < parts.length;) {
    const code = parts[i++]
    if (!code) continue
    if (code[0] === 'R' || code[0] === 'C') {
      const from = parts[i++] ?? ''
      const path = parts[i++] ?? ''
      if (path) out.push({ path, from, status: code[0] === 'R' ? 'renamed' : 'added', adds: 0, dels: 0 })
    } else {
      const path = parts[i++] ?? ''
      const status = code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified'
      if (path) out.push({ path, status, adds: 0, dels: 0 })
    }
  }
  return out
}

/** Numstat is NUL-safe too; a rename has an empty path field, then its old and new paths. */
export function parseNumstat(raw: string): Map<string, { adds: number; dels: number; binary?: boolean }> {
  const parts = raw.split('\0')
  if (parts.at(-1) === '') parts.pop()
  const out = new Map<string, { adds: number; dels: number; binary?: boolean }>()
  for (let i = 0; i < parts.length;) {
    const first = parts[i++]
    if (!first) continue
    const one = first.indexOf('\t')
    const two = first.indexOf('\t', one + 1)
    if (one < 0 || two < 0) continue
    const addsText = first.slice(0, one)
    const delsText = first.slice(one + 1, two)
    const stat = { adds: number(addsText), dels: number(delsText), ...(addsText === '-' || delsText === '-' ? { binary: true } : {}) }
    let path = first.slice(two + 1)
    if (!path) {
      i++ // the rename's old path; the entry is keyed by its new one
      path = parts[i++] ?? ''
    }
    if (path) out.set(path, stat)
  }
  return out
}

function trackedChanges(statusRaw: string, statRaw: string): TrackedChange[] {
  const stats = parseNumstat(statRaw)
  return parseNameStatus(statusRaw).map((change) => ({ ...change, ...(stats.get(change.path) ?? { adds: 0, dels: 0 }) }))
}

const changePaths = (change: TrackedChange): string[] => [...new Set([change.from, change.path].filter((p): p is string => !!p))]
// Pathspecs are root-relative (:/ and top) because name-status and numstat paths are, whatever the cwd.
const excludeSpec = (path: string): string => `:(top,exclude,literal)${path}`
const onlySpec = (path: string): string => `:(top,literal)${path}`
const MAX_PATHSPEC_ARGS = 16_000
const MAX_PIECEMEAL = 500
const PIECEMEAL_PARALLEL = 4

const asDiff = (change: TrackedChange, skipped: FileDiff['skipped'], unreviewed?: string): FileDiff => ({
  path: change.path,
  status: change.status,
  ...(change.from ? { from: change.from } : {}),
  adds: change.adds,
  dels: change.dels,
  hunks: [],
  ...(skipped ? { skipped } : {}),
  ...(unreviewed ? { unreviewed } : {})
})

function appendPatch(patch: string, more: string): string {
  if (!more) return patch
  return `${patch}${more}${more.endsWith('\n') ? '' : '\n'}`
}

/** A diff that overflowed the process-output cap is retried file by file so one file cannot fail the review. */
async function trackedDiffs(cwd: string, baseSha: string, changes: readonly TrackedChange[]): Promise<{ patch: string; excluded: FileDiff[] }> {
  let patch = ''
  const excluded: FileDiff[] = []
  // Bounded: one git per file must not run unbounded or serially for a huge change; the rest is named, not dropped.
  const some = changes.slice(0, MAX_PIECEMEAL)
  for (const change of changes.slice(MAX_PIECEMEAL)) excluded.push(asDiff(change, 'unreviewed', 'collection limit'))
  for (let at = 0; at < some.length; at += PIECEMEAL_PARALLEL) {
    const batch = some.slice(at, at + PIECEMEAL_PARALLEL)
    const results = await Promise.all(
      batch.map((change) =>
        exec
          .run('git', ['-c', 'core.quotepath=off', 'diff', ...DIFF_FLAGS, '--no-textconv', '-M', baseSha, '--', ...changePaths(change).map(onlySpec)], { cwd })
          .catch((e: unknown) => e as Error)
      )
    )
    batch.forEach((change, i) => {
      const r = results[i] as RunResult | Error
      if (r instanceof Error || r.code !== 0) {
        const why = r instanceof Error ? r.message : firstLine(r.stderr)
        excluded.push(asDiff(change, /printed too much/.test(why) ? 'large' : 'unreviewed', /printed too much/.test(why) ? undefined : 'diff failed'))
      } else if (patch.length + r.stdout.length > MAX_OUTPUT) excluded.push(asDiff(change, 'unreviewed', 'diff output budget'))
      else patch = appendPatch(patch, r.stdout)
    })
  }
  return { patch, excluded }
}

/** Where the repository is rooted and how far `cwd` sits inside it; `ls-files` paths are cwd-relative, diff paths root-relative. */
type RepoContext = { top: string; prefix: string }

/** Root-relative paths whose diff a repository attribute suppresses (`diff: unset`), from every attribute source git reads. */
async function diffUnset(ctx: RepoContext, rootPaths: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>()
  // Chunk by characters like the pathspec budget: argv length, not path count, is the OS limit.
  const chunks: string[][] = []
  let chunk: string[] = []
  let size = 0
  for (const path of rootPaths) {
    if (chunk.length && size + path.length + 1 > MAX_PATHSPEC_ARGS) {
      chunks.push(chunk)
      chunk = []
      size = 0
    }
    chunk.push(path)
    size += path.length + 1
  }
  if (chunk.length) chunks.push(chunk)
  for (const paths of chunks) {
    const r = await exec
      .run('git', ['-c', 'core.quotepath=off', 'check-attr', '-z', 'diff', '--', ...paths], { cwd: ctx.top })
      .catch(() => null)
    if (!r || r.code !== 0) continue
    const parts = r.stdout.split('\0')
    for (let i = 0; i + 2 < parts.length; i += 3)
      if (parts[i + 1] === 'diff' && parts[i + 2] === 'unset') out.add(parts[i])
  }
  return out
}

type NulScan = 'text' | 'nul' | 'unknown'

/** NUL bytes make git treat a file as binary; their absence means a suppressed diff is still reviewable text. */
async function fileNulScan(path: string): Promise<NulScan> {
  const stat = await lstat(path).catch(() => null)
  if (!stat) return 'unknown'
  if (stat.isSymbolicLink()) return 'text'
  if (!stat.isFile()) return 'unknown'
  try {
    for await (const chunk of createReadStream(path)) if ((chunk as Buffer).includes(0)) return 'nul'
    return 'text'
  } catch {
    return 'unknown'
  }
}

/** Streams the base blob too: collecting it as one string would hit the same output cap being diagnosed. */
async function blobNulScan(cwd: string, object: string): Promise<NulScan> {
  const child = spawn('git', ['cat-file', 'blob', object], {
    cwd,
    env: { ...process.env, PATH: await terminalPath() },
    stdio: ['ignore', 'pipe', 'ignore']
  })
  return new Promise((done) => {
    let scan: NulScan = 'text'
    let bad = false
    let settled = false
    const finish = (result: NulScan) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      done(result)
    }
    const timer = setTimeout(() => {
      bad = true
      child.kill('SIGKILL')
    }, 10_000)
    child.stdout.on('data', (chunk: Buffer) => {
      if (chunk.includes(0)) {
        scan = 'nul'
        child.kill('SIGKILL')
      }
    })
    child.on('error', () => finish('unknown'))
    child.on('close', (code) => finish(scan === 'nul' ? 'nul' : bad || code !== 0 ? 'unknown' : 'text'))
  })
}

/** Both sides of an attribute-suppressed change without NUL bytes: its diff overflowed the probe but is text. */
async function suppressedNulScan(cwd: string, ctx: RepoContext, baseSha: string, change: TrackedChange): Promise<NulScan> {
  const oldPath = change.status === 'added' ? undefined : (change.from ?? change.path)
  const newPath = change.status === 'deleted' ? undefined : change.path
  if (oldPath) {
    const scan = await blobNulScan(cwd, `${baseSha}:${oldPath}`)
    if (scan !== 'text') return scan
  }
  return newPath ? fileNulScan(join(ctx.top, newPath)) : 'text'
}

function syntheticSymlinkDiff(path: string, target: string): string | null {
  if (/[\r\n]/.test(path) || /[\r\n]/.test(target)) return null
  return [
    `diff --git a/${path} b/${path}`,
    'new file mode 120000',
    '--- /dev/null',
    `+++ b/${path}`,
    '@@ -0,0 +1 @@',
    `+${target}`,
    ''
  ].join('\n')
}

/** The workspace's changes against where its branch left the base: commits, uncommitted and new files. */
export async function collectDiff(cwd: string, baseSetting: string, prefer?: string): Promise<Collected> {
  const branch = (await git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).trim()
  const headSha = (await git(cwd, 'rev-parse', 'HEAD')).trim()
  const base = await baseRef(cwd, baseSetting, prefer)
  const baseSha = (await git(cwd, 'merge-base', 'HEAD', base)).trim()

  const [statusRaw, statRaw] = await Promise.all([
    git(cwd, 'diff', '--name-status', '-z', '-M', baseSha, '--'),
    git(cwd, 'diff', '--numstat', '-z', '-M', baseSha, '--')
  ])
  const tracked = trackedChanges(statusRaw, statRaw)
  const excluded: FileDiff[] = []
  const reviewable: TrackedChange[] = []
  const suppressed: TrackedChange[] = []
  for (const change of tracked) {
    const credential = changePaths(change).some(credentialPath)
    const skipped = credential ? 'unreviewed' : changePaths(change).some((p) => LOCKFILE.test(p)) ? 'lockfile' : change.adds + change.dels > MAX_CHANGED_LINES ? 'large' : undefined
    if (skipped) excluded.push(asDiff(change, skipped, credential ? CREDENTIAL_REASON : undefined))
    else if (change.binary) suppressed.push(change)
    else reviewable.push(change)
  }

  // A `-diff`/`binary` attribute makes git report `- -` and show no hunks for ordinary text: find the
  // attribute-suppressed ones and re-diff them as text, keeping true binaries on the normal path.
  let contextPromise: Promise<RepoContext> | undefined
  const context = (): Promise<RepoContext> =>
    (contextPromise ??= Promise.all([git(cwd, 'rev-parse', '--show-toplevel'), git(cwd, 'rev-parse', '--show-prefix')]).then(
      ([top, prefix]) => {
        const trimmed = prefix.trim()
        return { top: top.trim(), prefix: trimmed ? `${trimmed.replace(/\/+$/, '')}/` : '' }
      },
      // Without the root, attribute checks degrade to cwd-relative guesses that can only under-report suppression.
      () => ({ top: cwd, prefix: '' })
    ))
  const unsetPaths = [...new Set(suppressed.flatMap(changePaths))]
  const unset = unsetPaths.length ? await diffUnset(await context(), unsetPaths).catch(() => new Set<string>()) : new Set<string>()
  const probeable = suppressed.filter((change) => changePaths(change).some((p) => unset.has(p)))
  const probeSet = new Set(probeable)
  const keptBinary = suppressed.filter((change) => !probeSet.has(change))
  const recovered: { change: TrackedChange; diff: string }[] = []
  const probeSome = probeable.slice(0, MAX_PIECEMEAL)
  for (const change of probeable.slice(MAX_PIECEMEAL)) excluded.push(asDiff(change, 'unreviewed', 'collection limit'))
  for (let at = 0; at < probeSome.length; at += PIECEMEAL_PARALLEL) {
    const batch = probeSome.slice(at, at + PIECEMEAL_PARALLEL)
    const results = await Promise.all(
      batch.map((change) =>
        exec
          .run('git', ['-c', 'core.quotepath=off', 'diff', ...DIFF_FLAGS, '--no-textconv', '--text', '-M', baseSha, '--', ...changePaths(change).map(onlySpec)], { cwd })
          .catch((e: unknown) => e as Error)
      )
    )
    const overflow: TrackedChange[] = []
    batch.forEach((change, i) => {
      const r = results[i] as RunResult | Error
      if (r instanceof Error && r.message.includes('printed too much')) overflow.push(change)
      else if (r instanceof Error || r.code !== 0 || !r.stdout) excluded.push(asDiff(change, 'unreviewed', 'diff probe failed'))
      else if (r.stdout.includes('\0')) keptBinary.push(change)
      else recovered.push({ change, diff: r.stdout })
    })
    // A suppressed diff too big to probe is still reviewable text when neither side holds NUL bytes.
    for (const change of overflow) {
      const scan = await suppressedNulScan(cwd, await context(), baseSha, change)
      if (scan === 'text') excluded.push(asDiff(change, 'large'))
      else if (scan === 'unknown') excluded.push(asDiff(change, 'unreviewed', 'binary probe failed'))
      else keptBinary.push(change)
    }
  }

  const exclusions = [
    ...new Set([
      ...excluded.flatMap((file) => (file.from ? [file.from, file.path] : [file.path])),
      ...recovered.flatMap(({ change }) => changePaths(change))
    ])
  ]
  let patch = ''
  try {
    // git diff has no --pathspec-from-file, and one argv entry per excluded file can pass the OS limit
    // (about 32K characters on Windows): past a budget, collect change by change instead.
    const specs = exclusions.map(excludeSpec)
    if (specs.reduce((n, spec) => n + spec.length + 1, 0) > MAX_PATHSPEC_ARGS) throw new Error('printed too much: pathspec list too long')
    patch = await git(cwd, 'diff', ...DIFF_FLAGS, '--no-textconv', '-M', baseSha, '--', ':/', ...specs)
  } catch (e) {
    // A huge aggregate diff must not lose every file: collect one change at a time and classify only the overflow.
    if (!(e instanceof Error) || !e.message.includes('printed too much')) throw e
    const piecemeal = await trackedDiffs(cwd, baseSha, [...reviewable, ...keptBinary])
    patch = piecemeal.patch
    excluded.push(...piecemeal.excluded)
  }
  for (const { change, diff } of recovered) {
    if (patch.length + diff.length > MAX_OUTPUT) excluded.push(asDiff(change, 'unreviewed', 'diff output budget'))
    else patch = appendPatch(patch, diff)
  }

  const untrackedAll = (await git(cwd, 'ls-files', '--others', '--exclude-standard', '-z'))
    .split('\0')
    .filter((p) => p && !p.startsWith('.orca/'))
  // shortcut: the first 200 new files; more than that is not a change a person reviews.
  const untracked = untrackedAll.slice(0, 200)
  for (const path of untrackedAll.slice(200))
    excluded.push({ path, status: 'added', adds: 0, dels: 0, hunks: [], skipped: 'unreviewed', unreviewed: 'collection limit' })
  for (const path of untracked) {
    if (credentialPath(path)) {
      excluded.push({ path, status: 'added', adds: 0, dels: 0, hunks: [], skipped: 'unreviewed', unreviewed: CREDENTIAL_REASON })
      continue
    }
    const stat = await lstat(join(cwd, path)).catch(() => null)
    if (stat?.isSymbolicLink()) {
      const target = await readlink(join(cwd, path)).catch(() => '')
      const synthetic = target && syntheticSymlinkDiff(path, target)
      if (synthetic && patch.length + synthetic.length <= MAX_OUTPUT) patch = appendPatch(patch, synthetic)
      else excluded.push({ path, status: 'added', adds: 0, dels: 0, hunks: [], skipped: 'unreviewed', unreviewed: 'unsupported symlink' })
      continue
    }
    if (!stat?.isFile()) {
      excluded.push({ path, status: 'added', adds: 0, dels: 0, hunks: [], skipped: 'unreviewed', unreviewed: 'not a regular file' })
      continue
    }
    // --no-index exits 1 when the files differ, which they always do here.
    const r = await exec
      .run('git', ['-c', 'core.quotepath=off', 'diff', ...DIFF_FLAGS, '--no-textconv', '--no-index', '--', '/dev/null', path], { cwd })
      .catch((e: unknown) => e as Error)
    if (r instanceof Error || r.code > 1 || !r.stdout) {
      const why = r instanceof Error ? r.message : firstLine(r.stderr)
      excluded.push({
        path,
        status: 'added',
        adds: 0,
        dels: 0,
        hunks: [],
        skipped: /printed too much/.test(why) ? 'large' : 'unreviewed',
        ...(/printed too much/.test(why) ? {} : { unreviewed: 'diff failed' })
      })
      continue
    }
    let out = r.stdout
    // --no-index honors .gitattributes too: a suppressed text file shows only the binary marker.
    if (/^Binary files /m.test(out)) {
      const ctx = await context()
      const rootPath = `${ctx.prefix}${path}`
      if ((await diffUnset(ctx, [rootPath])).has(rootPath)) {
        const r2 = await exec
          .run('git', ['-c', 'core.quotepath=off', 'diff', ...DIFF_FLAGS, '--no-textconv', '--text', '--no-index', '--', '/dev/null', path], { cwd })
          .catch((e: unknown) => e as Error)
        if (!(r2 instanceof Error) && r2.code <= 1 && r2.stdout && !r2.stdout.includes('\0')) out = r2.stdout
        else if (r2 instanceof Error && r2.message.includes('printed too much')) {
          const scan = await fileNulScan(join(cwd, path))
          if (scan === 'text') excluded.push({ path, status: 'added', adds: 0, dels: 0, hunks: [], skipped: 'large' })
          else if (scan === 'unknown')
            excluded.push({ path, status: 'added', adds: 0, dels: 0, hunks: [], skipped: 'unreviewed', unreviewed: 'binary probe failed' })
          if (scan !== 'nul') continue
        } else if (r2 instanceof Error || r2.code > 1 || !r2.stdout) {
          excluded.push({ path, status: 'added', adds: 0, dels: 0, hunks: [], skipped: 'unreviewed', unreviewed: 'diff probe failed' })
          continue
        }
      }
    }
    if (patch.length + out.length > MAX_OUTPUT) {
      excluded.push({ path, status: 'added', adds: 0, dels: 0, hunks: [], skipped: 'unreviewed', unreviewed: 'diff output budget' })
      continue
    }
    patch = appendPatch(patch, out)
  }
  const dirty = (await git(cwd, 'status', '--porcelain')).trim() !== ''
  return { branch, base, baseSha, headSha, dirty, patch, excluded }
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
