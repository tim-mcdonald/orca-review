import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { PanelState } from './protocol'

const ready: PanelState = {
  workspace: { id: 'w1', name: 'api' },
  review: {
    state: 'ready',
    branch: 'feature',
    base: 'origin/main',
    round: 1,
    summary: 'Adds a retry.',
    phase: 'idle',
    findings: [
      { id: 'F1', severity: 'bug', title: 'Retries forever', detail: '', file: 'a.ts', line: 3, status: 'open' },
      { id: 'F2', severity: 'info', title: 'Renamed helper', detail: '', file: 'b.ts', status: 'open' }
    ]
  }
}

test('lists open findings and sends the fixable ones to an agent', async () => {
  const asked: string[] = []
  const host = mockHost({
    capabilities: ['workspace:read'],
    requests: {
      'review.state': () => ready,
      'review.fix': () => (asked.push('fix'), { terminalId: 't1' })
    }
  })
  const view = await mount(panel, { host })
  // The info finding is a note: not counted as open, not listed, not sent to the agent.
  assert.equal(view.find({ role: 'status' })?.text, '1 open')
  assert.ok(JSON.stringify(view.tree()).includes('Retries forever'))
  assert.equal(JSON.stringify(view.tree()).includes('Renamed helper'), false)
  assert.ok(JSON.stringify(view.tree()).includes('1 note in the review'))
  await view.press({ text: 'Fix 1 with agent' })
  assert.deepEqual(asked, ['fix'])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('offers a first review when the workspace has none', async () => {
  const host = mockHost({
    capabilities: ['workspace:read'],
    requests: { 'review.state': () => ({ workspace: { id: 'w1', name: 'api' }, review: null }) }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Review changes' }))
  assert.equal(view.find({ text: 'Open review' }), null)
  await view.unmount()
})

test('a failed verification is not hidden behind a clear review', async () => {
  const failed: PanelState = {
    workspace: { id: 'w1', name: 'api' },
    review: {
      state: 'ready',
      branch: 'feature',
      base: 'origin/main',
      round: 1,
      summary: 'Adds a retry.',
      phase: 'idle',
      findings: [],
      verification: { round: 1, command: 'npm test', status: 'failed', startedAt: 1, exitCode: 1 }
    }
  }
  const host = mockHost({
    capabilities: ['workspace:read'],
    requests: { 'review.state': () => failed }
  })
  const view = await mount(panel, { host })
  assert.equal(view.find({ role: 'status' })?.text, 'Verification failed')
  await view.unmount()
})

test('incomplete coverage is not hidden behind a clear review', async () => {
  const partial: PanelState = {
    workspace: { id: 'w1', name: 'api' },
    review: {
      state: 'ready',
      branch: 'feature',
      base: 'origin/main',
      round: 1,
      summary: 'Adds a retry.',
      phase: 'idle',
      findings: [],
      coverage: { files: 2, hunks: 4, promptHunks: 2, deferredHunks: 2, excludedFiles: 0, largeFiles: 0, changedLines: 50, modelGroupedHunks: 4 }
    }
  }
  const host = mockHost({
    capabilities: ['workspace:read'],
    requests: { 'review.state': () => partial }
  })
  const view = await mount(panel, { host })
  assert.equal(view.find({ role: 'status' })?.text, 'Partial review')
  await view.unmount()
})
