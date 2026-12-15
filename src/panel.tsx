// The Review sidebar panel: the focused workspace's review at a glance. The review tab has the detail.
import {
  atom,
  Badge,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Heading,
  List,
  ListItem,
  on,
  plugin,
  read,
  Row,
  Select,
  set,
  settings,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import { coverageGaps, fixTargets, phaseText, prText } from './guide'
import { UNCONFINED_REVIEWERS, type AgentOptions, type Finding, type PanelState } from './protocol'

const state = atom<PanelState | null>(null)
const failure = atom('')
const agentOptions = atom<AgentOptions | null>(null)
const preferences = atom<Record<string, string>>({})

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))
let optionsGeneration = 0

const DIRECT_REVIEWERS: readonly { value: string; label: string }[] = [
  { value: 'claude', label: 'Claude (read-only)' },
  { value: 'pi', label: 'Pi (read-only)' },
  { value: 'opencode', label: 'OpenCode (read-only)' },
  { value: 'agy', label: 'Antigravity (read-only)' },
  { value: 'devin', label: 'Devin (reads outside workspace)' }
]


const isTerminalReviewer = (reviewer: string): boolean => reviewer.toLowerCase().startsWith('terminal:')

const backendAgent = (reviewer: string): string =>
  isTerminalReviewer(reviewer) ? reviewer.slice('terminal:'.length) : reviewer === 'agy' ? 'antigravity' : reviewer

const backendAgents = (reviewer: string): string[] => {
  const backend = backendAgent(reviewer)
  // The direct adapter runs the `opencode` command, which either Orca agent id can represent.
  return backend === 'opencode' ? ['opencode', 'opencode2'] : [backend]
}

async function refreshAgents(workspaceId: string | null): Promise<void> {
  const generation = ++optionsGeneration
  if (!workspaceId) {
    set(agentOptions, null)
    return
  }
  try {
    const all = await settings.get()
    const value = (key: string, fallback = ''): string => (typeof all[key] === 'string' ? all[key].trim() : fallback)
    const reviewerAgent = value('reviewerAgent', 'claude') || 'claude'
    const fixingAgent = value('agent', 'claude') || 'claude'
    const values = {
      reviewerAgent,
      agent: fixingAgent,
      model: value('model'),
      reviewerEffort: value('reviewerEffort'),
      fixModel: value('fixModel'),
      fixEffort: value('fixEffort')
    }
    const answer = await plugin.request('review.agentOptions', {
      workspaceId,
      agents: [...new Set([...backendAgents(reviewerAgent), fixingAgent])]
    })
    if (generation === optionsGeneration) {
      set(preferences, values)
      set(agentOptions, answer)
    }
  } catch {
    if (generation === optionsGeneration) set(agentOptions, { supported: false, agents: [], models: {} })
  }
}

// The workspace whose agent catalog is loaded: review events alone do not re-read it.
let agentsFor: string | null | undefined

const refresh = (): Promise<void> =>
  plugin.request('review.state').then(
    (answer) => {
      set(state, answer)
      const id = answer.workspace?.id ?? null
      if (id !== agentsFor) {
        agentsFor = id
        void refreshAgents(id)
      }
    },
    (e: unknown) => set(failure, message(e))
  )

const refreshAll = (): Promise<void> => {
  agentsFor = undefined
  return refresh()
}

/** Model and effort syntax is per agent, so changing an agent drops the choices made for the old one. */
const DEPENDENT: Record<string, string[]> = {
  reviewerAgent: ['model', 'reviewerEffort'],
  agent: ['fixModel', 'fixEffort']
}

async function choose(key: string, value: string): Promise<void> {
  set(failure, '')
  try {
    await settings.set(key, value)
    for (const dependent of DEPENDENT[key] ?? []) await settings.set(dependent, '')
  } catch (e) {
    set(failure, message(e))
  }
  await refreshAll()
}

async function act(name: 'review.run' | 'review.open' | 'review.fix' | 'review.cancelFix'): Promise<void> {
  set(failure, '')
  try {
    await plugin.request(name, {})
  } catch (e) {
    set(failure, message(e))
  }
  await refresh()
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('review.changed', refresh), on('workspace.changed', refresh), settings.onDidChange(refreshAll))
  void refreshAll()
}

const DEFAULT_CHOICE = '__default'
const withCurrent = (
  options: readonly { value: string; label: string; disabled?: boolean }[],
  current: string
): { value: string; label: string; disabled?: boolean }[] =>
  current && !options.some((option) => option.value === current)
    ? [...options, { value: current, label: current }]
    : [...options]

function modelChoices(models: readonly { id: string; label: string }[], current: string) {
  return withCurrent(
    [
      { value: DEFAULT_CHOICE, label: 'Agent default' },
      ...models.map((model) => ({ value: model.id, label: model.label }))
    ],
    current
  )
}

function effortChoices(
  models: readonly { id: string; isDefault: boolean; efforts: readonly { value: string; label: string }[] }[],
  model: string,
  current: string
) {
  const chosen = models.find((row) => row.id === model) ?? models.find((row) => row.isDefault) ?? models[0]
  return withCurrent(
    [{ value: DEFAULT_CHOICE, label: "Model's default" }, ...(chosen?.efforts ?? []).map((effort) => ({ value: effort.value, label: effort.label }))],
    current
  )
}

const pickValue = (value: string): string => (value === DEFAULT_CHOICE ? '' : value)

const ICON = { bug: 'bug', warning: 'warning', info: 'info' } as const
const where = (f: Finding): string => `${f.severity}, ${f.file}${f.line ? `:${f.line}` : ''}`

export default function Panel() {
  const current = read(state)
  const error = read(failure)
  const catalog = read(agentOptions)
  const prefs = read(preferences)
  if (!current) return error ? <Callout tone="danger">{error}</Callout> : <Spinner label="Loading the review" />
  if (!current.workspace)
    return <EmptyState icon="bug" title="No workspace" description="Focus a workspace to review its changes." />
  const r = current.review
  // Clean means no open bug or warning: info findings are notes, shown in the review tab only.
  const all = r?.findings.filter((f) => f.status === 'open') ?? []
  const open = all.filter((f) => f.severity !== 'info')
  // Threads from the pull request are open too, but go to an agent one at a time, from the tab.
  const fixable = r ? fixTargets(r).length : 0
  const notes = all.filter((f) => f.severity === 'info').length
  const fixing = r?.findings.filter((f) => f.status === 'fixing').length ?? 0
  const verification = r?.verification
  const gaps = coverageGaps(r?.coverage)
  const busy = r && phaseText(r.phase, r.findings)
  const reviewer = prefs.reviewerAgent || 'claude'
  const fixingAgent = prefs.agent || 'claude'
  const terminalReviewer = isTerminalReviewer(reviewer)
  const reviewerBackend = backendAgent(reviewer)
  const unconfined = UNCONFINED_REVIEWERS.includes(reviewerBackend.trim().toLowerCase())
  const catalogAgents = catalog?.supported ? catalog.agents : []
  const reviewerModelAgent = backendAgents(reviewer).find((agent) => catalog?.models[agent]) ?? reviewerBackend
  const reviewerModels = catalog?.models[reviewerModelAgent]?.models ?? []
  const fixingModels = catalog?.models[fixingAgent]?.models ?? []
  const reviewerOptions = withCurrent(
    [
      ...DIRECT_REVIEWERS,
      ...catalogAgents.map((agent) => ({ value: `terminal:${agent.id}`, label: `${agent.name} (terminal, not read-only)` }))
    ],
    reviewer
  )
  const fixingOptions = withCurrent(
    catalogAgents.map((agent) => ({ value: agent.id, label: agent.name })),
    fixingAgent
  )
  const reviewerModelOptions = modelChoices(reviewerModels, prefs.model ?? '')
  const reviewerEffortOptions = terminalReviewer ? effortChoices(reviewerModels, prefs.model ?? '', prefs.reviewerEffort ?? '') : []
  const fixingModelOptions = modelChoices(fixingModels, prefs.fixModel ?? '')
  const fixingEffortOptions = effortChoices(fixingModels, prefs.fixModel ?? '', prefs.fixEffort ?? '')
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>{current.workspace.name}</Heading>
        {r?.state === 'ready' && (
          <Badge
            tone={
              fixing > 0
                ? 'accent'
                : open.length > 0
                  ? 'warning'
                  : verification?.status === 'failed' || verification?.status === 'error'
                    ? 'danger'
                    : gaps.length > 0
                      ? 'warning'
                      : verification?.status === 'running'
                        ? 'accent'
                        : 'success'
            }
          >
            {fixing > 0
              ? `Fixing ${fixing}`
              : open.length > 0
                ? `${open.length} open`
                : verification?.status === 'failed' || verification?.status === 'error'
                  ? 'Verification failed'
                  : gaps.length > 0
                    ? 'Partial review'
                    : verification?.status === 'running'
                      ? 'Verifying'
                      : 'Clear'}
          </Badge>
        )}
      </Row>
      {error && <Callout tone="danger">{error}</Callout>}
      {unconfined && (
        <Callout tone="warning" title="Reviewer can read outside the workspace">
          {reviewerBackend} is not confined to the workspace, so a prompt-injected review can read other files on this
          computer. Choose another reviewer for code you do not trust.
        </Callout>
      )}
      {r?.reviewRejected && (
        <Callout tone="danger" title="Review file rejected">
          {r.reviewRejected}
        </Callout>
      )}
      {r?.state === 'error' && !r.reviewRejected && (
        <Callout tone="danger" title="Review failed">
          {r.error ?? 'The reviewer did not answer.'}
        </Callout>
      )}
      {!r && (
        <EmptyState
          icon="bug"
          title="Not reviewed yet"
          description="A read-only agent groups this workspace's changes in reading order and flags bugs."
        />
      )}
      {r?.pr && <Text muted>{prText(r.pr)}</Text>}
      {busy && <Spinner label={r.progress ?? busy.title} />}
      {r?.state === 'ready' && <Text muted>{r.summary}</Text>}
      <Row gap="xs" wrap>
        {r && <Button onPress={() => act('review.open')}>Open review</Button>}
        {r?.state !== 'reviewing' && (!r || r.phase === 'idle') && (
          <Button variant={r ? 'outline' : 'solid'} icon="refresh" onPress={() => act('review.run')}>
            {r ? 'Review again' : 'Review changes'}
          </Button>
        )}
        {r?.phase === 'idle' && r.state === 'ready' && fixable > 0 && (
          <Button variant="outline" icon="agent" onPress={() => act('review.fix')}>
            Fix {fixable} with agent
          </Button>
        )}
        {(r?.phase === 'starting' || r?.phase === 'fixing') && (
          <Button variant="outline" icon="close" onPress={() => act('review.cancelFix')}>
            Cancel fix
          </Button>
        )}
      </Row>
      {catalog?.supported && (
        <Collapsible title="Agent preferences" description="Choose the default reviewer and fixing agents, models, and effort.">
          <Select label="Reviewer" value={reviewer} options={reviewerOptions} onChange={(value) => void choose('reviewerAgent', value)} />
          {terminalReviewer && (
            <Callout tone="warning" title="Not read-only">
              A terminal reviewer runs with your normal permissions, and text in the reviewed code can steer it. It is
              refused for pull requests you did not open.
            </Callout>
          )}
          {reviewerModelOptions.length > 1 && (
            <Select
              label="Reviewer model"
              value={prefs.model || DEFAULT_CHOICE}
              options={reviewerModelOptions}
              onChange={(value) => void choose('model', pickValue(value))}
            />
          )}
          {reviewerEffortOptions.length > 1 && (
            <Select
              label="Reviewer effort"
              value={prefs.reviewerEffort || DEFAULT_CHOICE}
              options={reviewerEffortOptions}
              onChange={(value) => void choose('reviewerEffort', pickValue(value))}
            />
          )}
          <Select label="Fixing agent" value={fixingAgent} options={fixingOptions} onChange={(value) => void choose('agent', value)} />
          {fixingModelOptions.length > 1 && (
            <Select
              label="Fixing model"
              value={prefs.fixModel || DEFAULT_CHOICE}
              options={fixingModelOptions}
              onChange={(value) => void choose('fixModel', pickValue(value))}
            />
          )}
          {fixingEffortOptions.length > 1 && (
            <Select
              label="Fixing effort"
              value={prefs.fixEffort || DEFAULT_CHOICE}
              options={fixingEffortOptions}
              onChange={(value) => void choose('fixEffort', pickValue(value))}
            />
          )}
        </Collapsible>
      )}
      {notes > 0 && <Text muted>{`${notes} ${notes === 1 ? 'note' : 'notes'} in the review`}</Text>}
      {open.length > 0 && (
        <List label="Open findings">
          {open.map((f) => (
            <ListItem title={f.title} description={where(f)} icon={ICON[f.severity]} onPress={() => act('review.open')} />
          ))}
        </List>
      )}
    </Stack>
  )
}
