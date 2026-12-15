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
      { id: 'F2', severity: 'info', title: 'Renamed helper', detail: '', file: 'b.ts', status: 'open' },
      { id: 'F3', severity: 'warning', title: 'Reviewer thread', detail: '', file: 'c.ts', status: 'open', source: 'pr', author: 'alice' }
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
  // The pull-request thread is open but not a note; only the info finding is a note.
  assert.equal(view.find({ role: 'status' })?.text, '2 open')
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
      coverage: { files: 2, hunks: 4, promptHunks: 2, deferredHunks: 2, excludedFiles: 0, largeFiles: 0, unreviewedFiles: 0, modeChanges: 0, changedLines: 50, modelGroupedHunks: 4 }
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

test('shows Orca agent, model, and effort choices when the host catalog is available', async () => {
  const host = mockHost({
    settings: { reviewerAgent: 'terminal:codex', agent: 'codex' },
    requests: {
      'review.state': { workspace: { id: 'w1', name: 'api' }, review: null },
      'review.agentOptions': {
        supported: true,
        agents: [
          {
            id: 'codex',
            name: 'Codex',
            default: false,
            launch: { surfaces: ['terminal'], model: 'terminal', effort: true, modelCatalog: 'static' }
          }
        ],
        models: {
          codex: {
            agent: 'codex',
            status: 'listed',
            models: [
              {
                id: 'gpt-5.2-codex',
                label: 'GPT-5.2 Codex',
                isDefault: true,
                efforts: [{ value: 'high', label: 'High' }]
              }
            ],
            truncated: false
          }
        }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  const collapsible = view.find({ type: 'Collapsible', text: /Agent preferences/ })
  assert.ok(collapsible, 'agent preferences are visible')
  await view.toggle(collapsible)
  assert.equal(view.valueOf({ type: 'Select', label: 'Reviewer' }), 'terminal:codex')
  assert.equal(view.valueOf({ type: 'Select', label: 'Fixing agent' }), 'codex')
  await view.select({ type: 'Select', label: 'Reviewer model' }, 'gpt-5.2-codex')
  await view.select({ type: 'Select', label: 'Reviewer effort' }, 'high')
  assert.equal(host.data().settings.model, 'gpt-5.2-codex')
  assert.equal(host.data().settings.reviewerEffort, 'high')
  // Model syntax is per agent: switching the reviewer drops the old agent's model and effort.
  await view.select({ type: 'Select', label: 'Reviewer' }, 'claude')
  assert.equal(host.data().settings.reviewerAgent, 'claude')
  assert.equal(host.data().settings.model, '')
  assert.equal(host.data().settings.reviewerEffort, '')
  await view.unmount()
})

test('hides the dynamic picker on older hosts', async () => {
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'review.state': { workspace: { id: 'w1', name: 'api' }, review: null },
        'review.agentOptions': { supported: false, agents: [], models: {} }
      }
    })
  })
  await view.settled()
  assert.equal(view.find({ type: 'Collapsible', text: /Agent preferences/ }), null)
  await view.unmount()
})

test('warns when the reviewer can read outside the workspace and when the review file was rejected', async () => {
  const rejected: PanelState = { ...ready, review: { ...ready.review!, reviewRejected: 'The review file failed its integrity check.' } }
  const view = await mount(panel, {
    host: mockHost({
      settings: { reviewerAgent: 'terminal:Devin' },
      requests: { 'review.state': () => rejected, 'review.agentOptions': { supported: false, agents: [], models: {} } }
    })
  })
  await view.settled()
  assert.ok(view.find({ type: 'Callout', text: /outside the workspace/ }))
  assert.ok(view.find({ type: 'Callout', text: /integrity check/ }))
  await view.unmount()
})
