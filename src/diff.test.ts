import { assert, test } from 'orca/testing'
import { newLines, parseDiff } from './diff'

const PATCH = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,4 @@
 keep
--- old comment
+++ new comment
 tail
 end
diff --git a/old.ts b/new.ts
similarity index 90%
rename from old.ts
rename to new.ts
index 1..2 100644
--- a/old.ts
+++ b/new.ts
@@ -5 +5 @@
-x
+y
\\ No newline at end of file
diff --git a/gone.ts b/gone.ts
deleted file mode 100644
index 1..0
--- a/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-one
-two
diff --git a/logo.png b/logo.png
new file mode 100644
index 0..1
Binary files /dev/null and b/logo.png differ
diff --git a/package-lock.json b/package-lock.json
index 1..2 100644
--- a/package-lock.json
+++ b/package-lock.json
@@ -1 +1 @@
-{}
+{"a":1}
`

test('reads files, statuses and hunks, and leaves binary files and lockfiles out', () => {
  const { files, hunks } = parseDiff(PATCH)
  assert.deepEqual(
    files.map((f) => [f.path, f.status, f.skipped, f.hunks]),
    [
      ['src/a.ts', 'modified', undefined, ['h1']],
      ['new.ts', 'renamed', undefined, ['h2']],
      ['gone.ts', 'deleted', undefined, ['h3']],
      ['logo.png', 'added', 'binary', []],
      ['package-lock.json', 'modified', 'lockfile', []]
    ]
  )
  assert.equal(files[1]?.from, 'old.ts')
  assert.deepEqual(hunks.map((h) => [h.id, h.file]), [['h1', 'src/a.ts'], ['h2', 'new.ts'], ['h3', 'gone.ts']])
})

test('a changed line that looks like a file header stays in its hunk', () => {
  const { files, hunks } = parseDiff(PATCH)
  assert.deepEqual(hunks[0]?.lines, [' keep', '--- old comment', '+++ new comment', ' tail', ' end'])
  assert.deepEqual([files[0]?.adds, files[0]?.dels], [1, 1])
  assert.deepEqual(newLines(hunks[0]!), [1, 2, 3, 4])
  // A deletion shows no line of the new file.
  assert.deepEqual(newLines(hunks[2]!), [])
})

test('a file with too many changed lines is listed without its hunks', () => {
  const body = Array.from({ length: 1501 }, (_, i) => `+line ${i}`).join('\n')
  const { files, hunks } = parseDiff(
    `diff --git a/big.txt b/big.txt\nnew file mode 100644\n--- /dev/null\n+++ b/big.txt\n@@ -0,0 +1,1501 @@\n${body}\n`
  )
  assert.equal(files[0]?.skipped, 'large')
  assert.equal(hunks.length, 0)
})


test('a mode-only change is visible as file metadata', () => {
  const { files, hunks } = parseDiff('diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n')
  assert.deepEqual(files[0]?.modeChange, { from: '100644', to: '100755' })
  assert.equal(files[0]?.skipped, undefined)
  assert.equal(hunks.length, 0)
})

test('a path with a space loses the trailing tab git adds to its headers', () => {
  const { files, hunks } = parseDiff('diff --git a/my file.txt b/my file.txt\nindex 1..2 100644\n--- a/my file.txt\t\n+++ b/my file.txt\t\n@@ -1 +1 @@\n-a\n+b\n')
  assert.equal(files[0]?.path, 'my file.txt')
  assert.equal(hunks[0]?.file, 'my file.txt')
})
