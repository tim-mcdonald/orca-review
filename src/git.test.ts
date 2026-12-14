import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { assertRef, collectDiff, exec, parseNameStatus, parseNumstat } from './git'

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'review-loop-git-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'test')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1\n')
  git('add', '.')
  git('commit', '-qm', 'base')
  git('checkout', '-qb', 'feature')
  return dir
}

test('untracked collection reports files outside the cap instead of dropping them silently', async () => {
  const dir = repo()
  for (let n = 0; n < 201; n++) writeFileSync(join(dir, `new-${String(n).padStart(3, '0')}.txt`), 'x\n')
  const diff = await collectDiff(dir, 'main')
  assert.equal(diff.excluded.filter((f) => f.skipped === 'unreviewed' && f.unreviewed === 'collection limit').length, 1)
})


test('credential-shaped files are represented without sending their contents to the reviewer', async () => {
  const dir = repo()
  mkdirSync(join(dir, '.aws'), { recursive: true })
  writeFileSync(join(dir, '.aws', 'credentials'), 'aws_access_key_id=UNTRACKED_CANARY\n')
  writeFileSync(join(dir, '.npmrc'), '//registry.npmjs.org/:_authToken=TRACKED_CANARY\n')
  execFileSync('git', ['add', '.npmrc'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'add npmrc'], { cwd: dir })
  writeFileSync(join(dir, '.npmrc'), '//registry.npmjs.org/:_authToken=TRACKED_CANARY_2\n')
  const diff = await collectDiff(dir, 'main')
  assert.equal(diff.excluded.some((f) => f.path === '.aws/credentials' && f.unreviewed === 'credential-shaped file'), true)
  assert.equal(diff.excluded.some((f) => f.path === '.npmrc' && f.unreviewed === 'credential-shaped file'), true)
  assert.equal(diff.patch.includes('UNTRACKED_CANARY'), false)
  assert.equal(diff.patch.includes('TRACKED_CANARY'), false)
})

test('an untracked symlink to a directory is represented as a symlink, not silently omitted', async () => {
  const dir = repo()
  mkdirSync(join(dir, 'target'))
  symlinkSync('target', join(dir, 'linked-dir'), 'dir')
  const diff = await collectDiff(dir, 'main')
  assert.equal(diff.excluded.some((f) => f.path === 'linked-dir'), false)
  assert.match(diff.patch, /diff --git a\/linked-dir b\/linked-dir[\s\S]*new file mode 120000[\s\S]*\+target/)
})

test('a large tracked file is excluded before diff collection instead of failing the review', async () => {
  const dir = repo()
  writeFileSync(join(dir, 'big.ts'), Array.from({ length: 1600 }, (_, i) => `export const x${i} = ${i}`).join('\n'))
  execFileSync('git', ['add', 'big.ts'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'add big'], { cwd: dir })
  const diff = await collectDiff(dir, 'main')
  const big = diff.excluded.find((f) => f.path === 'big.ts')
  assert.equal(big?.skipped, 'large')
  assert.equal(diff.patch.includes('x1599'), false)
})



test('long stderr keeps its first line as well as its tail', async () => {
  const result = await exec.run('/bin/sh', [
    '-c',
    'echo first-error >&2; i=0; while [ $i -lt 600 ]; do echo 01234567890123456789 >&2; i=$((i + 1)); done; echo last-error >&2; exit 1'
  ])
  assert.match(result.stderr, /^first-error\n/)
  assert.match(result.stderr, /last-error\n?$/)
  assert.ok(result.stderr.length < 9000)
})

test('a timed-out command kills the descendant processes it spawned', async () => {
  if (process.platform === 'win32') return
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review-loop-process-')))
  const pidFile = join(dir, 'child.pid')
  const started = Date.now()
  await assert.rejects(
    exec.run('/bin/sh', ['-c', 'sleep 3 & echo $! > "$1"; wait', 'sh', pidFile], { timeoutMs: 100 }),
    /timed out/
  )
  assert.ok(Date.now() - started < 1000)
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  assert.ok(pid > 0)
  let alive = true
  for (let n = 0; n < 20 && alive; n++) {
    await new Promise((resolve) => setTimeout(resolve, 25))
    try {
      process.kill(pid, 0)
    } catch {
      alive = false
    }
  }
  assert.equal(alive, false)
})

test('many excluded files fall back to per-change diffs instead of a huge argv', async () => {
  const dir = repo()
  for (let n = 0; n < 800; n++) {
    mkdirSync(join(dir, `pkg-${n}`))
    writeFileSync(join(dir, `pkg-${n}`, 'yarn.lock'), `lock ${n}\n`)
  }
  writeFileSync(join(dir, 'a.ts'), 'export const a = 2\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'many'], { cwd: dir })
  const realRun = exec.run
  let longest = 0
  exec.run = (cmd, args, options) => {
    longest = Math.max(longest, args.length)
    return realRun(cmd, args, options)
  }
  try {
    const diff = await collectDiff(dir, 'main')
    assert.equal(diff.excluded.filter((f) => f.skipped === 'lockfile').length, 800)
    assert.match(diff.patch, /export const a = 2/)
    assert.equal(diff.patch.includes('lock 1'), false)
    assert.ok(longest < 40)
  } finally {
    exec.run = realRun
  }
})

test('collection from a subdirectory still covers and excludes root-relative paths', async () => {
  const dir = repo()
  mkdirSync(join(dir, 'sub'))
  writeFileSync(join(dir, 'sub', 'yarn.lock'), 'lock\n')
  writeFileSync(join(dir, 'a.ts'), 'export const a = 3\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'sub'], { cwd: dir })
  const diff = await collectDiff(join(dir, 'sub'), 'main')
  assert.match(diff.patch, /export const a = 3/)
  assert.equal(diff.patch.includes('yarn.lock'), false)
  assert.equal(diff.excluded.some((f) => f.path === 'sub/yarn.lock' && f.skipped === 'lockfile'), true)
})

test('a lockfile renamed to another name is still classified as a lockfile', async () => {
  const dir = repo()
  writeFileSync(join(dir, 'yarn.lock'), Array.from({ length: 30 }, (_, i) => `entry ${i}`).join('\n') + '\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'lock'], { cwd: dir })
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir })
  execFileSync('git', ['merge', '-q', 'feature'], { cwd: dir })
  execFileSync('git', ['checkout', '-qb', 'other'], { cwd: dir })
  execFileSync('git', ['mv', 'yarn.lock', 'deps.txt'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'rename'], { cwd: dir })
  const diff = await collectDiff(dir, 'main')
  assert.equal(diff.excluded.some((f) => f.path === 'deps.txt' && f.skipped === 'lockfile'), true)
})

test('refs that git would read as options are refused, including the forge base branch', async () => {
  assert.throws(() => assertRef('--output=/tmp/x'))
  assert.equal(assertRef('origin/main'), 'origin/main')
  const dir = repo()
  const diff = await collectDiff(dir, '', '--upload-pack=x')
  assert.equal(diff.base, 'main')
  await assert.rejects(collectDiff(dir, '-x'), /was not found/)
})

test('name-status and numstat parsing handles renames, copies, binary rows and odd paths', () => {
  const status = parseNameStatus(['R100', 'old.ts', 'new.ts', 'C75', 'src.ts', 'copy.ts', 'D', 'gone.ts', 'M', 'we ird\tname.ts', ''].join('\0'))
  assert.deepEqual(status, [
    { path: 'new.ts', from: 'old.ts', status: 'renamed', adds: 0, dels: 0 },
    { path: 'copy.ts', from: 'src.ts', status: 'added', adds: 0, dels: 0 },
    { path: 'gone.ts', status: 'deleted', adds: 0, dels: 0 },
    { path: 'we ird\tname.ts', status: 'modified', adds: 0, dels: 0 }
  ])
  const stats = parseNumstat(['1\t2\tplain.ts', '-\t-\timg.png', '3\t4\t', 'old.ts', 'new.ts', ''].join('\0'))
  assert.deepEqual(stats.get('plain.ts'), { adds: 1, dels: 2 })
  assert.deepEqual(stats.get('img.png'), { adds: 0, dels: 0 })
  assert.deepEqual(stats.get('new.ts'), { adds: 3, dels: 4 })
  assert.equal(stats.has('old.ts'), false)
})
