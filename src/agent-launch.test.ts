import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { launchAgentWithPreferences } from './agent-launch'

function fakeHost(hasCatalog: boolean) {
  const calls: { method: string; params: Record<string, unknown> }[] = []
  const orca = {
    host: {
      has: (method: string) => hasCatalog && (method === 'agents.catalog' || method === 'agents.models'),
      call: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params })
        return method === 'agents.catalog'
          ? { agents: [] }
          : method === 'agents.models'
            ? {
                agent: params.agent,
                status: 'builtin',
                models: [{ id: 'default-model', label: 'Default model', isDefault: true, efforts: [{ value: 'high', label: 'High' }] }],
                truncated: false
              }
            : { terminalId: 't1' }
      }
    }
  } as OrcaWorkerApi
  return { calls, orca }
}

test('passes model and effort only when the host exposes the agent catalog API', async () => {
  const modern = fakeHost(true)
  await launchAgentWithPreferences(modern.orca, {
    workspaceId: 'w1',
    agent: 'codex',
    prompt: 'fix',
    model: 'gpt-5.2-codex',
    effort: 'high'
  })
  assert.deepEqual(modern.calls.at(-1)?.params, {
    workspaceId: 'w1',
    agent: 'codex',
    prompt: 'fix',
    model: 'gpt-5.2-codex',
    effort: 'high'
  })

  await launchAgentWithPreferences(modern.orca, { workspaceId: 'w1', agent: 'codex', effort: 'high' })
  assert.deepEqual(modern.calls.at(-1)?.params, {
    workspaceId: 'w1',
    agent: 'codex',
    model: 'default-model',
    effort: 'high'
  })

  const legacy = fakeHost(false)
  await launchAgentWithPreferences(legacy.orca, {
    workspaceId: 'w1',
    agent: 'codex',
    prompt: 'fix',
    model: 'gpt-5.2-codex',
    effort: 'high'
  })
  assert.deepEqual(legacy.calls.at(-1)?.params, { workspaceId: 'w1', agent: 'codex', prompt: 'fix' })
})
