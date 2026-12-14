import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { launchAgentWithPreferences, readAgentCatalog, resolveAgentId } from './agent-launch'
import { exec } from './git'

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

test('falls back to the Orca CLI for installed agents on older hosts', async () => {
  const realRun = exec.run
  const commands: string[][] = []
  exec.run = async (cmd, args) => {
    commands.push([cmd, ...args])
    return {
      code: 0,
      stdout: JSON.stringify({
        ok: true,
        result: { agents: [{ id: 'codex', name: 'Codex', default: true }] }
      }),
      stderr: ''
    }
  }
  try {
    const legacy = fakeHost(false)
    assert.deepEqual(await readAgentCatalog(legacy.orca, 'w1', '/repo'), [
      {
        id: 'codex',
        name: 'Codex',
        default: true,
        launch: { surfaces: ['terminal'], model: 'none', effort: false, modelCatalog: 'none' }
      }
    ])
    assert.deepEqual(commands[0], ['orca', 'agent', 'installed', '--worktree', 'path:/repo', '--json'])
  } finally {
    exec.run = realRun
  }
})


test('refuses a launch answer that does not name its terminal', async () => {
  const modern = fakeHost(true)
  modern.orca.host.call = async () => ({ terminalId: '' })
  await assert.rejects(
    launchAgentWithPreferences(modern.orca, { workspaceId: 'w1', agent: 'codex', prompt: 'fix' }),
    /did not name the agent terminal/
  )
})

test('closes the stray terminal when a launch does not name it, and resolves the catalog id case-insensitively', async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = []
  let launched = false
  const orca = {
    host: {
      has: (method: string) => method === 'agents.catalog' || method === 'agents.models',
      call: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params })
        if (method === 'agents.catalog')
          return { agents: [{ id: 'my-agent.v2', name: 'My', default: false, launch: { surfaces: ['terminal'] } }] }
        if (method === 'agent.launch') {
          launched = true
          return {}
        }
        if (method === 'agents.list')
          return { agents: launched ? [{ terminalId: 'stray', agent: 'my-agent.v2', state: 'working' }] : [] }
        return {}
      }
    }
  } as unknown as OrcaWorkerApi
  await assert.rejects(
    launchAgentWithPreferences(orca, { workspaceId: 'w1', agent: 'My-Agent.V2', prompt: 'x' }),
    /stray terminal was closed/
  )
  assert.equal(calls.find((c) => c.method === 'agent.launch')?.params.agent, 'my-agent.v2')
  assert.deepEqual(calls.find((c) => c.method === 'terminal.close')?.params, { terminalId: 'stray' })
})

test('says the agent may still be running when the stray terminal cannot be found', async () => {
  const modern = fakeHost(false)
  modern.orca.host.call = async () => ({ terminalId: '' })
  await assert.rejects(
    launchAgentWithPreferences(modern.orca, { workspaceId: 'w1', agent: 'codex' }),
    /may still be running/
  )
})

test('resolveAgentId matches the catalog case-insensitively and passes unknown ids through', async () => {
  const orca = {
    host: {
      has: () => true,
      call: async () => ({ agents: [{ id: 'Cursor-Agent', name: 'Cursor', launch: { surfaces: ['terminal'], model: 'none' } }] })
    }
  } as unknown as OrcaWorkerApi
  assert.equal(await resolveAgentId(orca, 'w1', 'cursor-agent'), 'Cursor-Agent')
  assert.equal(await resolveAgentId(orca, 'w1', 'other'), 'other')
  assert.equal(await resolveAgentId(fakeHost(false).orca, 'w1', 'Codex'), 'Codex')
})

test('closes the one new terminal when Orca does not name the launched terminal', async () => {
  const calls: string[] = []
  let listed = 0
  const orca = {
    host: {
      has: () => false,
      call: async (method: string, params: Record<string, unknown>) => {
        calls.push(method)
        if (method === 'agents.list') return { agents: listed++ === 0 ? [] : [{ terminalId: 'new1', agent: 'codex' }] }
        if (method === 'terminal.close') assert.equal(params.terminalId, 'new1')
        return {}
      }
    }
  } as unknown as OrcaWorkerApi
  await assert.rejects(launchAgentWithPreferences(orca, { workspaceId: 'w1', agent: 'codex' }), /stray terminal was closed/)
  assert.ok(calls.includes('terminal.close'))
})
