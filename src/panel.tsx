// The Review sidebar panel: the focused workspace's review at a glance. The review tab has the detail.
import {
  atom,
  Badge,
  Button,
  Callout,
  EmptyState,
  Heading,
  List,
  ListItem,
  on,
  plugin,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import { coverageGaps, fixTargets, phaseText, prText } from './guide'
import type { Finding, PanelState } from './protocol'

const state = atom<PanelState | null>(null)
const failure = atom('')

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const refresh = (): Promise<void> =>
  plugin.request('review.state').then(
    (answer) => set(state, answer),
    (e: unknown) => set(failure, message(e))
  )

async function act(name: 'review.run' | 'review.open' | 'review.fix'): Promise<void> {
  set(failure, '')
  try {
    await plugin.request(name, {})
  } catch (e) {
    set(failure, message(e))
  }
  await refresh()
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('review.changed', refresh), on('workspace.changed', refresh))
  void refresh()
}

const ICON = { bug: 'bug', warning: 'warning', info: 'info' } as const
const where = (f: Finding): string => `${f.severity}, ${f.file}${f.line ? `:${f.line}` : ''}`

export default function Panel() {
  const current = read(state)
  const error = read(failure)
  if (!current) return error ? <Callout tone="danger">{error}</Callout> : <Spinner label="Loading the review" />
  if (!current.workspace)
    return <EmptyState icon="bug" title="No workspace" description="Focus a workspace to review its changes." />
  const r = current.review
  // Clean means no open bug or warning: info findings are notes, shown in the review tab only.
  const all = r?.findings.filter((f) => f.status === 'open') ?? []
  const open = all.filter((f) => f.severity !== 'info')
  // Threads from the pull request are open too, but go to an agent one at a time, from the tab.
  const fixable = r ? fixTargets(r).length : 0
  const notes = all.length - fixable
  const fixing = r?.findings.filter((f) => f.status === 'fixing').length ?? 0
  const verification = r?.verification
  const gaps = coverageGaps(r?.coverage)
  const busy = r && phaseText(r.phase, r.findings)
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
      {r?.state === 'error' && (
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
      {busy && <Spinner label={busy.title} />}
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
      </Row>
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
