import { assert, test } from 'orca/testing'
import { parseDiff } from './diff'
import { applyReply, fixPrompt, fixTargets, phaseOf, phaseText, reviewPrompt } from './guide'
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
  // A dismissed finding is not re-checked, only named as closed so it is not raised again.
  assert.equal(/<previous_findings>[\s\S]*"F4"[\s\S]*<\/previous_findings>/.test(reviewPrompt(before, '')), false)
  assert.match(reviewPrompt(before, ''), /<settled_findings>[\s\S]*"F4"/)
  const done = applyReply(
    before,
    JSON.stringify({ previous: [{ id: 'F1', status: 'fixed', note: 'guarded now' }, { id: 'F2', status: 'open' }] })
  )
  assert.deepEqual(done.findings.map((f) => f.status), ['fixed', 'open', 'open', 'dismissed'])
  assert.equal(done.findings[0]?.note, 'guarded now')
})

test('a repeat of a known finding adds no card, and a bug on a fixed one reopens it', () => {
  const finding = { detail: 'd', file: 'a.ts' }
  const before = review({
    nextFinding: 5,
    findings: [
      { ...finding, id: 'F1', severity: 'bug', title: 'Wrong value', status: 'fixed' },
      { ...finding, id: 'F2', severity: 'info', title: 'Shipping uses the subtotal', status: 'open' },
      { ...finding, id: 'F3', severity: 'warning', title: 'No retry', status: 'dismissed' },
      { ...finding, id: 'F4', severity: 'bug', title: 'Leaks a handle', status: 'fixed' }
    ]
  })
  const done = applyReply(
    before,
    JSON.stringify({
      findings: [
        { severity: 'warning', title: 'wrong value.', detail: 'still wrong for 0', file: './a.ts', line: 2 },
        { severity: 'info', title: 'Shipping uses the subtotal', detail: 'again', file: 'a.ts' },
        { severity: 'bug', title: 'No retry', detail: 'again', file: 'a.ts' },
        // The same title in another file is another finding.
        { severity: 'info', title: 'No retry', detail: 'new', file: 'b.ts' }
      ],
      previous: [{ id: 'F4', status: 'open', note: 'the handle still leaks on error' }]
    })
  )
  assert.deepEqual(
    done.findings.map((f) => [f.id, f.severity, f.status, f.file]),
    [
      ['F1', 'warning', 'open', 'a.ts'],
      ['F2', 'info', 'open', 'a.ts'],
      ['F3', 'warning', 'dismissed', 'a.ts'],
      ['F4', 'bug', 'open', 'a.ts'],
      ['F5', 'info', 'open', 'b.ts']
    ]
  )
  assert.equal(done.findings[0]?.detail, 'still wrong for 0')
  assert.equal(done.findings[0]?.line, 2)
  assert.equal(done.findings[3]?.note, 'the handle still leaks on error')
  assert.equal(before.findings[0]?.status, 'fixed')
})

test('a re-check marks the lines that changed since the last review and limits new findings to them', () => {
  const first = review()
  assert.equal(reviewPrompt(first, '').includes('This is a re-check'), false)
  // Only the full review is asked to be exhaustive; the re-check stays narrow.
  assert.match(reviewPrompt(first, ''), /one full review[\s\S]*Report every problem/)
  assert.match(reviewPrompt(first, ''), /\n\+     2\| new\n/)
  // The fix rewrote one line of b.ts; a.ts is as it was.
  const now = review({ ...parseDiff(PATCH.replace('+two', '+2')), round: 2 })
  const prompt = reviewPrompt(now, '', first.hunks)
  assert.match(prompt, /This is a re-check/)
  // The scope is the whole function a fix touched, not only its changed lines.
  assert.match(prompt, /every function or block that contains a \* line/)
  assert.equal(/one full review|Report every problem/.test(prompt), false)
  assert.match(prompt, /\n  \+     2\| new\n/)
  assert.match(prompt, /\n  \+     1\| one\n\* \+     2\| 2\n/)
  assert.equal(prompt.includes('<settled_findings>\n'), false)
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
  assert.match(fixPrompt(r, fixTargets(r)), /fix its cause, not only the reported input/)
})

test('the running phase tells a first review, a re-check and the two stages of a fix apart', () => {
  const finding = { severity: 'bug' as const, title: 't', detail: 'd', file: 'a.ts' }
  const fixing = [{ ...finding, id: 'F1', status: 'fixing' as const }]
  const fix = { terminalId: 't1', ids: ['F1'], round: 1 }
  assert.equal(phaseOf(review()), 'reviewing')
  // A re-check is a new review that still carries what the agent was sent.
  assert.equal(phaseOf(review({ findings: fixing })), 'rechecking')
  assert.equal(phaseOf(review({ state: 'ready', findings: fixing, fix: { ...fix, working: false } })), 'starting')
  assert.equal(phaseOf(review({ state: 'ready', findings: fixing, fix: { ...fix, working: true } })), 'fixing')
  assert.equal(phaseOf(review({ state: 'ready' })), 'idle')
  assert.equal(phaseOf(review({ state: 'error' })), 'idle')
  assert.equal(phaseText('fixing', fixing)?.title, 'Agent is fixing 1 finding')
  assert.equal(phaseText('idle', fixing), null)
})
