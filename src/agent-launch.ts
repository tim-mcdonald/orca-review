// Agent catalog reads and launch preferences. Newer Orcas expose them through the plugin host API;
// the CLI can still answer the installed-agent list on older hosts, but not launch preferences.
import type { OrcaWorkerApi } from 'orca/worker'
import { exec } from './git'

export type AgentCatalogEntry = {
  id: string
  name: string
  default: boolean
  launch: {
    surfaces: ('chat' | 'terminal')[]
    model: 'none' | 'terminal' | 'chat' | 'both'
    effort: boolean
    modelCatalog: 'none' | 'static' | 'dynamic'
  }
}

export type AgentModelEntry = {
  id: string
  label: string
  description?: string
  isDefault: boolean
  defaultEffort?: string
  efforts: { value: string; label: string; description?: string }[]
}

export type AgentModels = {
  agent: string
  status: 'listed' | 'builtin' | 'listing'
  models: AgentModelEntry[]
  truncated: boolean
}

type AgentCatalogHost = {
  has(method: string): boolean
  call(method: string, params?: Record<string, unknown>): Promise<unknown>
}

const host = (orca: OrcaWorkerApi): AgentCatalogHost => orca.host as unknown as AgentCatalogHost

/** These methods shipped with the same host API addition as `agent.launch`'s model/effort params. */
export function hasAgentLaunchCatalog(orca: OrcaWorkerApi): boolean {
  try {
    return host(orca).has('agents.catalog') && host(orca).has('agents.models')
  } catch {
    return false
  }
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
const text = (value: unknown): string => (typeof value === 'string' ? value : '')

const cliCatalogCache = new Map<string, { at: number; agents: AgentCatalogEntry[] | null }>()

async function readCliAgentCatalog(workspacePath: string): Promise<AgentCatalogEntry[] | null> {
  const cached = cliCatalogCache.get(workspacePath)
  if (cached && Date.now() - cached.at < 60_000) return cached.agents
  const answer = await exec
    .run('orca', ['agent', 'installed', '--worktree', `path:${workspacePath}`, '--json'], { timeoutMs: 15_000 })
    .catch(() => null)
  if (!answer || answer.code !== 0) {
    cliCatalogCache.set(workspacePath, { at: Date.now(), agents: null })
    return null
  }
  let outer: unknown
  try {
    outer = JSON.parse(answer.stdout)
  } catch {
    cliCatalogCache.set(workspacePath, { at: Date.now(), agents: null })
    return null
  }
  const result = record(record(outer)?.result)
  const agents = (Array.isArray(result?.agents) ? result.agents : []).flatMap((row) => {
    const value = record(row)
    const id = text(value?.id)
    if (!value || !id) return []
    return [
      {
        id,
        name: text(value.name) || id,
        default: value.default === true,
        // The CLI fallback does not describe launch preferences; terminal is the only surface
        // older plugin hosts can launch, so model and effort stay unknown rather than implied.
        launch: { surfaces: ['terminal' as const], model: 'none' as const, effort: false, modelCatalog: 'none' as const }
      }
    ]
  })
  cliCatalogCache.set(workspacePath, { at: Date.now(), agents })
  return agents
}

export async function readAgentCatalog(
  orca: OrcaWorkerApi,
  workspaceId: string,
  workspacePath?: string
): Promise<AgentCatalogEntry[] | null> {
  if (!hasAgentLaunchCatalog(orca)) {
    return workspacePath ? await readCliAgentCatalog(workspacePath).catch(() => null) : null
  }
  const answer = record(await host(orca).call('agents.catalog', { workspaceId }))
  return (Array.isArray(answer?.agents) ? answer.agents : []).flatMap((row) => {
    const value = record(row)
    const launch = record(value?.launch)
    const id = text(value?.id)
    if (!value || !id || !launch) return []
    return [
      {
        id,
        name: text(value.name) || id,
        default: value.default === true,
        launch: {
          surfaces: (Array.isArray(launch.surfaces) ? launch.surfaces : []).filter(
            (surface): surface is 'chat' | 'terminal' => surface === 'chat' || surface === 'terminal'
          ),
          model:
            launch.model === 'terminal' || launch.model === 'chat' || launch.model === 'both'
              ? launch.model
              : 'none',
          effort: launch.effort === true,
          modelCatalog:
            launch.modelCatalog === 'static' || launch.modelCatalog === 'dynamic'
              ? launch.modelCatalog
              : 'none'
        }
      }
    ]
  })
}

export async function readAgentModels(
  orca: OrcaWorkerApi,
  workspaceId: string,
  agent: string
): Promise<AgentModels | null> {
  if (!hasAgentLaunchCatalog(orca)) return null
  const answer = record(await host(orca).call('agents.models', { workspaceId, agent, surface: 'terminal' }))
  const status = answer?.status
  return {
    agent,
    status: status === 'listed' || status === 'listing' ? status : 'builtin',
    models: (Array.isArray(answer?.models) ? answer.models : []).flatMap((row) => {
      const value = record(row)
      const id = text(value?.id)
      if (!value || !id) return []
      return [
        {
          id,
          label: text(value.label) || id,
          ...(text(value.description) ? { description: text(value.description) } : {}),
          isDefault: value.isDefault === true,
          ...(text(value.defaultEffort) ? { defaultEffort: text(value.defaultEffort) } : {}),
          efforts: (Array.isArray(value.efforts) ? value.efforts : []).flatMap((effortRow) => {
            const effort = record(effortRow)
            const effortValue = text(effort?.value)
            if (!effort) return []
            return effortValue
              ? [
                  {
                    value: effortValue,
                    label: text(effort.label) || effortValue,
                    ...(text(effort.description) ? { description: text(effort.description) } : {})
                  }
                ]
              : []
          })
        }
      ]
    }),
    truncated: answer?.truncated === true
  }
}

/** Orca ids are matched case-insensitively against the launch catalog (ids may hold '-' or '.'); older hosts get the id as typed. */
export async function resolveAgentId(orca: OrcaWorkerApi, workspaceId: string, agent: string): Promise<string> {
  if (!hasAgentLaunchCatalog(orca)) return agent
  const catalog = await readAgentCatalog(orca, workspaceId).catch(() => null)
  return catalog?.find((entry) => entry.id.toLowerCase() === agent.toLowerCase())?.id ?? agent
}

/** Launches through Orca, using host-managed model/effort preferences only when the host advertises that API. */
export async function launchAgentWithPreferences(
  orca: OrcaWorkerApi,
  params: { workspaceId: string; agent: string; prompt?: string; model?: string; effort?: string }
): Promise<{ terminalId: string }> {
  const supported = hasAgentLaunchCatalog(orca)
  const agent = await resolveAgentId(orca, params.workspaceId, params.agent)
  let model = params.model
  if (supported && !model && params.effort) {
    const models = await readAgentModels(orca, params.workspaceId, agent).catch(() => null)
    model = (models?.models.find((row) => row.isDefault) ?? models?.models[0])?.id
  }
  const listTerminals = async (): Promise<{ terminalId: string; agent: string }[] | null> => {
    try {
      const answer = record(await host(orca).call('agents.list', { workspaceId: params.workspaceId }))
      return (Array.isArray(answer?.agents) ? answer.agents : []).flatMap((row) => {
        const id = text(record(row)?.terminalId)
        return id ? [{ terminalId: id, agent: text(record(row)?.agent) }] : []
      })
    } catch {
      return null
    }
  }
  const before = await listTerminals()
  const result = await host(orca).call('agent.launch', {
    workspaceId: params.workspaceId,
    agent,
    ...(params.prompt ? { prompt: params.prompt } : {}),
    ...(supported && model ? { model, ...(params.effort ? { effort: params.effort } : {}) } : {})
  })
  const terminalId = text(record(result)?.terminalId)
  if (terminalId) return { terminalId }
  // The agent started but Orca did not say where: close the one new terminal for it if it can be found.
  const known = new Set((before ?? []).map((row) => row.terminalId))
  const fresh = ((await listTerminals()) ?? []).filter((row) => !known.has(row.terminalId) && row.agent.toLowerCase() === agent.toLowerCase())
  if (before && fresh.length === 1) {
    const closed = await host(orca).call('terminal.close', { terminalId: fresh[0].terminalId }).then(() => true, () => false)
    if (closed) throw new Error('Orca did not name the agent terminal it launched; the stray terminal was closed')
  }
  throw new Error('Orca did not name the agent terminal it launched; the agent may still be running, so check the workspace terminals')
}
