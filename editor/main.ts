// The review tab. It only draws the review file: every action is a request to the worker, which
// rewrites the file, and Orca hands the new document back. Text from the review is always set
// as text, never as HTML: the reviewer's words and the diff are untrusted.
import type { FileDiff, Finding, FindingStatus, Hunk, Review } from '../src/protocol'
import { CSS } from './style'

const SCHEMA: Review['schema'] = 'review-loop/v1'

let review: Review | null = null
let layout: 'guide' | 'files' = 'guide'
/** Groups, files and buckets the person folded; kept across redraws. */
const folded = new Set<string>(['bucket:fixed', 'bucket:dismissed'])
/** The finding, hunk or "change" whose question box is open. */
let asking = ''
let notice = ''

/** A child, or what `condition && child` leaves when the condition fails. */
type Child = Node | false | null | undefined | ''

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = '',
  text = '',
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text) node.textContent = text
  node.append(...children.filter((c): c is Node => Boolean(c)))
  return node
}

/** Runs a request; a refusal shows as a notice instead of vanishing. */
async function act(fn: () => unknown): Promise<void> {
  try {
    notice = ''
    await fn()
  } catch (e) {
    notice = e instanceof Error ? e.message : String(e)
  }
  render()
}

function button(label: string, onPress: () => unknown, cls = ''): HTMLButtonElement {
  const b = el('button', cls, label)
  b.type = 'button'
  b.addEventListener('click', () => void act(onPress))
  return b
}

function fold(key: string, summary: Node[], ...body: Child[]): HTMLElement {
  const d = el('details', 'fold', '', el('summary', '', '', ...summary), ...body)
  d.open = !folded.has(key)
  d.addEventListener('toggle', () => (d.open ? folded.delete(key) : folded.add(key)))
  return d
}

const request = orca.plugin.request.bind(orca.plugin)
const where = (f: Finding): string => (f.line ? `${f.file}:${f.line}` : f.file)
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** A question box that launches an agent in the workspace with the context named. */
function askBox(r: Review, key: string, target: { findingId?: string; hunkId?: string }): HTMLElement {
  if (asking !== key) return button('Ask agent', () => void (asking = key), 'quiet')
  const input = el('input')
  input.type = 'text'
  input.placeholder = 'Ask about this, then press Enter'
  input.setAttribute('aria-label', 'Question for the agent')
  const send = () =>
    act(async () => {
      await request('review.ask', { workspaceId: r.workspaceId, question: input.value, ...target })
      asking = ''
    })
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void send()
    if (e.key === 'Escape') void act(() => void (asking = ''))
  })
  queueMicrotask(() => input.focus())
  return el('span', 'ask', '', input, button('Send', send))
}

function findingCard(r: Review, f: Finding, inline = false): HTMLElement {
  const setStatus = (status: 'open' | 'dismissed') =>
    request('review.setStatus', { workspaceId: r.workspaceId, id: f.id, status })
  const inDiff = r.files.some((file) => file.path === f.file && file.status !== 'deleted')
  const place = inDiff
    ? button(where(f), () => request('review.openFile', { workspaceId: r.workspaceId, path: f.file }), 'link')
    : el('span', 'muted', where(f))
  return el(
    'article',
    `finding ${f.severity} ${f.status}`,
    '',
    el('header', '', '', el('span', `sev ${f.severity}`, f.severity), el('strong', '', f.title), el('span', 'muted', f.id)),
    !inline && place,
    el('p', '', f.detail),
    f.suggestion && el('p', 'suggestion', `Suggested fix: ${f.suggestion}`),
    f.note && el('p', 'muted', `Re-check: ${f.note}`),
    el(
      'footer',
      '',
      '',
      f.status === 'open' &&
        r.state === 'ready' &&
        !r.fix &&
        button('Fix with agent', () => request('review.fix', { workspaceId: r.workspaceId, ids: [f.id] })),
      f.status === 'fixing' && el('span', 'muted', 'An agent is fixing this'),
      askBox(r, `${inline ? 'inline' : 'list'}:${f.id}`, { findingId: f.id }),
      f.status === 'open' && button('Dismiss', () => setStatus('dismissed'), 'quiet'),
      (f.status === 'dismissed' || f.status === 'fixed') && button('Reopen', () => setStatus('open'), 'quiet')
    )
  )
}

const BUCKETS: readonly { status: FindingStatus; title: string }[] = [
  { status: 'open', title: 'Needs your attention' },
  { status: 'fixing', title: 'Agent is fixing' },
  { status: 'fixed', title: 'Fixed' },
  { status: 'dismissed', title: 'Dismissed' }
]
const SEVERITY_ORDER = { bug: 0, warning: 1, info: 2 }

function findingsView(r: Review): HTMLElement {
  const section = el('section', '', '', el('h2', '', 'Findings'))
  if (r.findings.length === 0)
    section.append(el('p', 'muted', r.state === 'reviewing' ? 'The reviewer is reading the change.' : 'The reviewer found nothing to flag.'))
  for (const bucket of BUCKETS) {
    const found = r.findings
      .filter((f) => f.status === bucket.status)
      .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    if (found.length > 0)
      section.append(
        fold(`bucket:${bucket.status}`, [el('span', '', `${bucket.title} (${found.length})`)], ...found.map((f) => findingCard(r, f)))
      )
  }
  return section
}

function hunkView(r: Review, h: Hunk, showFile: boolean): HTMLElement {
  const box = el(
    'div',
    'hunk',
    '',
    el(
      'div',
      'hunk-head',
      '',
      showFile
        ? button(h.file, () => request('review.openFile', { workspaceId: r.workspaceId, path: h.file }), 'link')
        : el('span', 'muted', `Line ${h.newStart}`),
      askBox(r, `hunk:${h.id}`, { hunkId: h.id })
    )
  )
  // Settled findings and ones awaiting a re-check may name lines of an older diff: list only.
  const here = r.findings.filter(
    (f) => r.state === 'ready' && f.file === h.file && f.line && (f.status === 'open' || f.status === 'fixing')
  )
  let o = h.oldStart
  let n = h.newStart
  for (const line of h.lines) {
    const sign = line[0]
    const oldNo = sign === '+' ? '' : String(o++)
    const newNo = sign === '-' ? '' : String(n++)
    box.append(
      el(
        'div',
        `row ${sign === '+' ? 'add' : sign === '-' ? 'del' : ''}`,
        '',
        el('span', 'no', oldNo),
        el('span', 'no', newNo),
        el('span', 'code', `${sign}${line.slice(1)}`)
      )
    )
    for (const f of here) if (newNo && f.line === Number(newNo)) box.append(findingCard(r, f, true))
  }
  return box
}

const fileLabel = (f: FileDiff): string =>
  `${f.status === 'renamed' && f.from ? `${f.from} -> ` : ''}${f.path}`

function changesView(r: Review): HTMLElement {
  const byId = new Map(r.hunks.map((h) => [h.id, h]))
  const hunksOf = (ids: readonly string[]): Hunk[] => ids.flatMap((id) => byId.get(id) ?? [])
  const section = el('section', '', '', el('h2', '', 'Changes'))
  // Until the reviewer answers there are no groups: show the diff by file meanwhile.
  if (layout === 'guide' && r.groups.length > 0) {
    r.groups.forEach((g, i) =>
      section.append(
        fold(
          `group:${i}`,
          [el('span', 'step', `${i + 1}`), el('strong', '', g.title), el('span', 'muted', plural(g.hunks.length, 'hunk'))],
          el('p', 'explain', g.explanation),
          ...hunksOf(g.hunks).map((h) => hunkView(r, h, true))
        )
      )
    )
    const skipped = r.files.filter((f) => f.skipped)
    if (skipped.length > 0)
      section.append(el('p', 'muted', `Not shown: ${skipped.map((f) => `${f.path} (${f.skipped})`).join(', ')}`))
    return section
  }
  for (const f of r.files)
    section.append(
      fold(
        `file:${f.path}`,
        [el('strong', '', fileLabel(f)), el('span', 'muted', `${f.status}, +${f.adds} -${f.dels}`)],
        f.skipped && el('p', 'muted', `Not shown (${f.skipped})`),
        ...hunksOf(f.hunks).map((h) => hunkView(r, h, false))
      )
    )
  return section
}

function headerView(r: Review): HTMLElement {
  const open = r.findings.filter((f) => f.status === 'open')
  const fixable = open.filter((f) => f.severity !== 'info')
  const adds = r.files.reduce((sum, f) => sum + f.adds, 0)
  const dels = r.files.reduce((sum, f) => sum + f.dels, 0)
  const state =
    r.state === 'reviewing'
      ? 'Reviewing'
      : r.state === 'error'
        ? 'Review failed'
        : r.fix
          ? 'Agent is fixing'
          : open.length > 0
            ? plural(open.length, 'open finding')
            : 'Clear'
  const tab = (name: typeof layout, label: string) => {
    const b = button(label, () => void (layout = name), layout === name ? 'tab on' : 'tab')
    b.setAttribute('aria-pressed', String(layout === name))
    return b
  }
  return el(
    'header',
    'top',
    '',
    el('div', '', '', el('h1', '', `${r.branch} against ${r.base}`), el('span', `pill ${r.state}`, state)),
    el(
      'p',
      'muted',
      `Review ${r.round}, ${plural(r.files.length, 'file')}, +${adds} -${dels}${r.dirty ? ', with uncommitted changes' : ''}, ${new Date(r.finishedAt ?? r.startedAt).toLocaleString(orca.locale)}`
    ),
    el(
      'div',
      'actions',
      '',
      r.state !== 'reviewing' && button('Review again', () => request('review.run', { workspaceId: r.workspaceId })),
      r.state === 'ready' &&
        !r.fix &&
        fixable.length > 0 &&
        button(`Fix ${plural(fixable.length, 'finding')} with agent`, () => request('review.fix', { workspaceId: r.workspaceId }), 'primary'),
      askBox(r, 'change', {}),
      el('span', 'tabs', '', tab('guide', 'Guide'), tab('files', 'Files'))
    )
  )
}

const root = el('main')
function render(): void {
  const r = review
  if (!r) {
    root.replaceChildren(el('p', 'muted', 'This file is not a Review Loop review.'))
    return
  }
  root.replaceChildren(
    headerView(r),
    el('div', '', '', notice && el('p', 'notice', notice), r.error && el('p', 'notice', r.error)),
    el('section', '', '', el('h2', '', 'Overview'), el('p', '', r.summary || (r.state === 'reviewing' ? 'The reviewer is reading the change. The diff is below meanwhile.' : 'No summary.'))),
    findingsView(r),
    changesView(r)
  )
}

document.head.append(el('style', '', CSS))
document.body.append(root)
orca.document?.onDidChange((doc) => {
  try {
    const parsed: unknown = doc.content.kind === 'text' ? JSON.parse(doc.content.text) : null
    review = (parsed as Review | null)?.schema === SCHEMA ? (parsed as Review) : null
  } catch {
    review = null
  }
  render()
})
