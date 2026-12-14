import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { collectDiff, exec } from './git'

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
