import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { parseDiff } from './diff'
import { collectDiff, exec, parseNameStatus, parseNumstat } from './git'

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

test('a multi-byte character split across output chunks is decoded whole', async () => {
  // 65535 ASCII bytes put the first byte of the first euro sign at the 64KB chunk boundary.
  const result = await exec.run('node', ['-e', "process.stdout.write('a'.repeat(65535) + '\\u20ac'.repeat(5))"])
  assert.equal(result.stdout.includes('\uFFFD'), false)
  assert.equal(result.stdout.split('\u20ac').length - 1, 5)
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

test('a -diff attribute cannot hide a text file\'s changes from the review', async () => {
  const dir = repo()
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir })
  writeFileSync(join(dir, 'secret.js'), 'line1\n')
  execFileSync('git', ['add', 'secret.js'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'secret'], { cwd: dir })
  execFileSync('git', ['checkout', '-qb', 'work'], { cwd: dir })
  writeFileSync(join(dir, 'secret.js'), 'line1\nline2 evil payload\n')
  writeFileSync(join(dir, '.gitattributes'), 'secret.js -diff\n')
  const diff = await collectDiff(dir, 'main')
  assert.match(diff.patch, /\+line2 evil payload/)
  assert.equal(diff.patch.includes('Binary files'), false)
  const { files, hunks } = parseDiff(diff.patch)
  assert.equal(files.find((f) => f.path === 'secret.js')?.skipped, undefined)
  assert.ok(hunks.some((h) => h.file === 'secret.js' && h.lines.some((line) => line.includes('evil payload'))))
})

test('the binary attribute macro and a subdirectory .gitattributes are recovered the same way', async () => {
  const dir = repo()
  mkdirSync(join(dir, 'sub'))
  writeFileSync(join(dir, 'macro.bin'), 'macro text\n')
  writeFileSync(join(dir, 'sub', 'deep.js'), 'deep text\n')
  writeFileSync(join(dir, '.gitattributes'), 'macro.bin binary\n')
  writeFileSync(join(dir, 'sub', '.gitattributes'), 'deep.js -diff\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'attrs'], { cwd: dir })
  writeFileSync(join(dir, 'macro.bin'), 'macro text\nmacro evil\n')
  writeFileSync(join(dir, 'sub', 'deep.js'), 'deep text\ndeep evil\n')
  const diff = await collectDiff(dir, 'main')
  assert.match(diff.patch, /\+macro evil/)
  assert.match(diff.patch, /\+deep evil/)
})

test('a true binary file stays binary even under a suppressing attribute', async () => {
  const dir = repo()
  writeFileSync(join(dir, 'real.bin'), 'A\0B\n')
  writeFileSync(join(dir, '.gitattributes'), 'real.bin -diff\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'bin'], { cwd: dir })
  writeFileSync(join(dir, 'real.bin'), 'A\0B\0C\n')
  const diff = await collectDiff(dir, 'main')
  assert.match(diff.patch, /Binary files .*real\.bin differ/)
  assert.equal(diff.patch.includes('\0'), false)
})

test('suppression committed only in the base still cannot hide the change', async () => {
  const dir = repo()
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir })
  writeFileSync(join(dir, 'secret.js'), 'line1\n')
  writeFileSync(join(dir, '.gitattributes'), 'secret.js -diff\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'attrs'], { cwd: dir })
  execFileSync('git', ['checkout', '-qb', 'work'], { cwd: dir })
  writeFileSync(join(dir, 'secret.js'), 'line1\nline2 evil payload\n')
  const diff = await collectDiff(dir, 'main')
  assert.match(diff.patch, /\+line2 evil payload/)
})

test('removing the attribute in the branch shows the diff without recovery', async () => {
  const dir = repo()
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir })
  writeFileSync(join(dir, 'secret.js'), 'line1\n')
  writeFileSync(join(dir, '.gitattributes'), 'secret.js -diff\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'attrs'], { cwd: dir })
  execFileSync('git', ['checkout', '-qb', 'work'], { cwd: dir })
  writeFileSync(join(dir, '.gitattributes'), '')
  writeFileSync(join(dir, 'secret.js'), 'line1\nline2 evil payload\n')
  const diff = await collectDiff(dir, 'main')
  assert.match(diff.patch, /\+line2 evil payload/)
  assert.equal(diff.patch.includes('Binary files'), false)
})

test('an untracked file suppressed by .gitattributes is recovered too', async () => {
  const dir = repo()
  writeFileSync(join(dir, '.gitattributes'), 'new.js -diff\n')
  writeFileSync(join(dir, 'new.js'), 'untracked evil\n')
  const diff = await collectDiff(dir, 'main')
  assert.match(diff.patch, /\+untracked evil/)
})

test('a suppressed tracked file whose recovery diff fails is unreviewed, not binary', async () => {
  const dir = repo()
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir })
  writeFileSync(join(dir, 'secret.js'), 'line1\n')
  execFileSync('git', ['add', 'secret.js'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'secret'], { cwd: dir })
  execFileSync('git', ['checkout', '-qb', 'work'], { cwd: dir })
  writeFileSync(join(dir, 'secret.js'), 'line1\nline2 evil payload\n')
  writeFileSync(join(dir, '.gitattributes'), 'secret.js -diff\n')
  const realRun = exec.run
  exec.run = (cmd, args, options) =>
    cmd === 'git' && args.includes('--text') ? Promise.resolve({ code: 128, stdout: '', stderr: 'probe failed' }) : realRun(cmd, args, options)
  try {
    const diff = await collectDiff(dir, 'main')
    const secret = diff.excluded.find((f) => f.path === 'secret.js')
    assert.equal(secret?.skipped, 'unreviewed')
    assert.equal(secret?.unreviewed, 'diff probe failed')
    assert.equal(parseDiff(diff.patch).files.some((f) => f.path === 'secret.js'), false)
  } finally {
    exec.run = realRun
  }
})

test('a suppressed untracked file whose recovery diff fails is unreviewed, not binary', async () => {
  const dir = repo()
  writeFileSync(join(dir, '.gitattributes'), 'new.js -diff\n')
  writeFileSync(join(dir, 'new.js'), 'untracked evil\n')
  const realRun = exec.run
  exec.run = (cmd, args, options) =>
    cmd === 'git' && args.includes('--text') ? Promise.resolve({ code: 1, stdout: '', stderr: 'probe failed' }) : realRun(cmd, args, options)
  try {
    const diff = await collectDiff(dir, 'main')
    const added = diff.excluded.find((f) => f.path === 'new.js')
    assert.equal(added?.skipped, 'unreviewed')
    assert.equal(added?.unreviewed, 'diff probe failed')
    assert.equal(parseDiff(diff.patch).files.some((f) => f.path === 'new.js'), false)
  } finally {
    exec.run = realRun
  }
})

test('a deleted file hidden by -diff still shows its removed lines', async () => {
  const dir = repo()
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir })
  writeFileSync(join(dir, 'old.js'), 'old line1\nold evil\n')
  writeFileSync(join(dir, '.gitattributes'), 'old.js -diff\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'old'], { cwd: dir })
  execFileSync('git', ['checkout', '-qb', 'work'], { cwd: dir })
  execFileSync('git', ['rm', '-q', 'old.js'], { cwd: dir })
  const diff = await collectDiff(dir, 'main')
  assert.match(diff.patch, /-old evil/)
})

test('suppression recovery works when collecting from a subdirectory', async () => {
  const dir = repo()
  mkdirSync(join(dir, 'sub'))
  writeFileSync(join(dir, 'sub', 'deep.js'), 'deep text\n')
  writeFileSync(join(dir, 'sub', '.gitattributes'), 'deep.js -diff\nnew.js -diff\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'sub'], { cwd: dir })
  writeFileSync(join(dir, 'sub', 'deep.js'), 'deep text\ndeep evil\n')
  writeFileSync(join(dir, 'sub', 'new.js'), 'new evil\n')
  const diff = await collectDiff(join(dir, 'sub'), 'main')
  assert.match(diff.patch, /\+deep evil/)
  assert.match(diff.patch, /\+new evil/)
})

test('a credential-shaped file hidden by -diff is excluded without its contents being probed', async () => {
  const dir = repo()
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir })
  writeFileSync(join(dir, 'credentials.json'), '{"token":"OLD"}\n')
  execFileSync('git', ['add', 'credentials.json'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'creds'], { cwd: dir })
  execFileSync('git', ['checkout', '-qb', 'work'], { cwd: dir })
  writeFileSync(join(dir, 'credentials.json'), '{"token":"TRACKED_SUPPRESSED_CANARY"}\n')
  writeFileSync(join(dir, '.env'), 'SECRET=UNTRACKED_SUPPRESSED_CANARY\n')
  writeFileSync(join(dir, '.gitattributes'), 'credentials.json -diff\n.env -diff\n')
  const diff = await collectDiff(dir, 'main')
  assert.equal(diff.patch.includes('SUPPRESSED_CANARY'), false)
  assert.equal(diff.excluded.some((f) => f.path === 'credentials.json' && f.unreviewed === 'credential-shaped file'), true)
  assert.equal(diff.excluded.some((f) => f.path === '.env' && f.unreviewed === 'credential-shaped file'), true)
})

test('a diff driver or textconv configured in .git/config is never executed', async () => {
  const dir = repo()
  writeFileSync(join(dir, 'x.js'), 'x\n')
  execFileSync('git', ['add', 'x.js'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'x'], { cwd: dir })
  const marker = join(dir, 'PWNED')
  execFileSync('git', ['config', 'diff.evil.command', `touch ${marker}`])
  execFileSync('git', ['config', 'diff.evil.textconv', `touch ${marker}`])
  writeFileSync(join(dir, '.gitattributes'), 'x.js diff=evil\n')
  writeFileSync(join(dir, 'x.js'), 'x\ny\n')
  const diff = await collectDiff(dir, 'main')
  assert.equal(existsSync(marker), false)
  assert.match(diff.patch, /\+y/)
})

test('an overflowing suppressed file with NUL on either side stays binary', async () => {
  const dir = repo()
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir })
  writeFileSync(join(dir, 'old.bin'), 'A\0B\n')
  writeFileSync(join(dir, 'new.bin'), 'text\n')
  writeFileSync(join(dir, '.gitattributes'), 'old.bin -diff\nnew.bin -diff\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'binaries'], { cwd: dir })
  execFileSync('git', ['checkout', '-qb', 'work'], { cwd: dir })
  writeFileSync(join(dir, 'old.bin'), 'text now\n')
  writeFileSync(join(dir, 'new.bin'), 'A\0B\n')
  const realRun = exec.run
  exec.run = (cmd, args, options) =>
    cmd === 'git' && args.includes('--text') ? Promise.reject(new Error('git printed too much')) : realRun(cmd, args, options)
  try {
    const diff = await collectDiff(dir, 'main')
    const { files } = parseDiff(diff.patch)
    assert.equal(files.find((f) => f.path === 'old.bin')?.skipped, 'binary')
    assert.equal(files.find((f) => f.path === 'new.bin')?.skipped, 'binary')
    assert.equal(diff.excluded.some((f) => f.skipped === 'large'), false)
  } finally {
    exec.run = realRun
  }
})

test('oversize suppressed text is large, not binary, on either side of the diff', async () => {
  const dir = repo()
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir })
  const huge = `${'a'.repeat(32 * 1024 * 1024 + 16)}\n`
  writeFileSync(join(dir, 'big.js'), huge)
  writeFileSync(join(dir, '.gitattributes'), 'big.js -diff\nnew.js -diff\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'huge'], { cwd: dir })
  execFileSync('git', ['checkout', '-qb', 'work'], { cwd: dir })
  writeFileSync(join(dir, 'big.js'), 'small\n')
  writeFileSync(join(dir, 'new.js'), huge)
  const diff = await collectDiff(dir, 'main')
  assert.equal(diff.excluded.find((f) => f.path === 'big.js')?.skipped, 'large')
  assert.equal(diff.excluded.find((f) => f.path === 'new.js')?.skipped, 'large')
  assert.equal(diff.patch.includes('Binary files'), false)
})

test('refs that git would read as options are refused, including the forge base branch', async () => {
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
  assert.deepEqual(stats.get('img.png'), { adds: 0, dels: 0, binary: true })
  assert.deepEqual(stats.get('new.ts'), { adds: 3, dels: 4 })
  assert.equal(stats.has('old.ts'), false)
})
