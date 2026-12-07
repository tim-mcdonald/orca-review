import { assert, test } from 'orca/testing'
import { parseDiff } from './diff'
import { applyReply, fixPrompt, fixTargets, reviewPrompt } from './guide'
import { SCHEMA, type Review } from './protocol'

const PATCH = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,2 +1,2 @@
 keep
-old
+new
diff --git a/b.ts b/b.ts
new file mode 100644
--- /dev/null
+++ b/b.ts
@@ -0,0 +1,2 @@
+one
+two
`

function review(over: Partial<Review> = {}): Review {
  return {
    schema: SCHEMA,
    workspaceId: 'w1',
    branch: 'feature',
    base: 'origin/main',
    baseSha: 'b',
    headSha: 'h',
    dirty: false,
    state: 'reviewing',
    startedAt: 0,
    round: 1,
    summary: '',
    ...parseDiff(PATCH),
    groups: [],
    findings: [],
    nextFinding: 1,
    ...over
  }
}

test('a reply is checked against the diff: unknown hunks go, missing ones get a last group', () => {
  const reply = `Here you go:\n\`\`\`json\n${JSON.stringify({
    summary: 'Renames a value.',
    groups: [{ title: 'New file', explanation: 'Adds b.', hunks: ['h2', 'h9', 'h2'] }],
    findings: [
      { severity: 'bug', title: 'Wrong value', detail: 'd', suggestion: 's', file: 'a.ts', line: 2 },
      // Line 40 is not in the diff: the finding stays, on the whole file.
      { severity: 'critical', title: 'Odd severity', detail: 'd', file: 'a.ts', line: 40 },
      { severity: 'bug', detail: 'no title' }
    ]
  })}\n\`\`\``
  const done = applyReply(review(), reply)
  assert.equal(done.summary, 'Renames a value.')
  assert.deepEqual(done.groups.map((g) => [g.title, g.hunks]), [['New file', ['h2']], ['Other changes', ['h1']]])
  assert.deepEqual(
    done.findings.map((f) => [f.id, f.severity, f.line, f.status]),
    [['F1', 'bug', 2, 'open'], ['F2', 'info', undefined, 'open']]
  )
  assert.equal(done.nextFinding, 3)
})

test('a re-check settles only findings the reviewer calls fixed', () => {
  const finding = { severity: 'bug' as const, title: 't', detail: 'd', file: 'a.ts' }
  const before = review({
    nextFinding: 5,
    findings: [
      { ...finding, id: 'F1', status: 'fixing' },
      { ...finding, id: 'F2', status: 'fixing' },
      { ...finding, id: 'F3', status: 'open' },
      { ...finding, id: 'F4', status: 'dismissed' }
    ]
  })
  assert.match(reviewPrompt(before, ''), /<previous_findings>[\s\S]*"F3"/)
  assert.equal(reviewPrompt(before, '').includes('"F4"'), false)
  const done = applyReply(
    before,
    JSON.stringify({ previous: [{ id: 'F1', status: 'fixed', note: 'guarded now' }, { id: 'F2', status: 'open' }] })
  )
  assert.deepEqual(done.findings.map((f) => f.status), ['fixed', 'open', 'open', 'dismissed'])
  assert.equal(done.findings[0]?.note, 'guarded now')
})

test('a reply without JSON is refused', () => {
  assert.throws(() => applyReply(review(), 'I could not review this.'), /did not answer with JSON/)
})

test('the fix prompt carries open bugs and warnings, not info or settled findings', () => {
  const finding = { title: 't', detail: 'd', file: 'a.ts', line: 2 }
  const r = review({
    findings: [
      { ...finding, id: 'F1', severity: 'bug', status: 'open' },
      { ...finding, id: 'F2', severity: 'info', status: 'open' },
      { ...finding, id: 'F3', severity: 'warning', status: 'dismissed' }
    ]
  })
  assert.deepEqual(fixTargets(r).map((f) => f.id), ['F1'])
  assert.deepEqual(fixTargets(r, ['F2']).map((f) => f.id), ['F2'])
  assert.match(fixPrompt(r, fixTargets(r)), /F1 \[bug\] a\.ts:2: t/)
})
