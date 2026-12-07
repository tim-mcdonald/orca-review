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
    fixing: false,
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
  assert.equal(view.find({ role: 'status' })?.text, '2 open')
  assert.ok(JSON.stringify(view.tree()).includes('Retries forever'))
  // The info finding is listed but not counted as fixable.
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
