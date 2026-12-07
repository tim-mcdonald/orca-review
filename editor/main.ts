// The review tab. It only draws the review file: every action is a request to the worker, which
// rewrites the file, and Orca hands the new document back. Text from the review is always set
// as text, never as HTML: the reviewer's words and the diff are untrusted.
import { phaseOf, phaseText } from '../src/guide'
import { SCHEMA, type FileDiff, type Finding, type FindingStatus, type Hunk, type Review } from '../src/protocol'
import { icon, type IconName } from './icons'
import { CSS } from './style'

let review: Review | null = null
let layout: 'guide' | 'files' = 'guide'
/** Groups, files and buckets the person folded; kept across redraws. */
const folded = new Set<string>(['bucket:fixed', 'bucket:dismissed'])
/** The finding, hunk or "change" whose question box is open. */
let asking = ''
/** What is typed in that box so far: every redraw builds a new input. */
let question = ''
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

/** A paragraph whose `backticked` spans are set as code. Every part is still text, never HTML. */
function prose(cls: string, text: string): HTMLElement {
  const p = el('p', cls)
  text.split(/`([^`\n]+)`/).forEach((part, i) => p.append(i % 2 ? el('code', '', part) : part))
  return p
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

function button(label: string, onPress: () => unknown, cls = 'outline', glyph?: IconName): HTMLButtonElement {
  const b = el('button', cls, '', glyph && icon(glyph), el('span', '', label))
  b.type = 'button'
  b.addEventListener('click', () => {
    // Busy until the request answers and the tab redraws: a second press cannot start it twice.
    b.disabled = true
    const first = b.firstElementChild
    if (first?.classList.contains('icon')) first.replaceWith(el('span', 'spin'))
    else b.prepend(el('span', 'spin'))
    void act(onPress)
  })
  return b
}

function fold(cls: string, key: string, summary: Child[], ...body: Child[]): HTMLElement {
  const d = el('details', cls, '', el('summary', '', '', icon('chevron', 'chev'), ...summary), ...body)
  d.open = !folded.has(key)
  d.addEventListener('toggle', () => (d.open ? folded.delete(key) : folded.add(key)))
  return d
}

const request = orca.plugin.request.bind(orca.plugin)
const where = (f: Finding): string => (f.line ? `${f.file}:${f.line}` : f.file)
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

function elapsed(since: number): string {
  const s = Math.max(0, Math.round((Date.now() - since) / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}

/** A question box that launches an agent in the workspace with the context named. */
function askBox(r: Review, key: string, target: { findingId?: string; hunkId?: string }): HTMLElement {
  if (asking !== key)
    return button(
      'Ask agent',
      () => {
        asking = key
        question = ''
      },
      'ghost',
      'ask'
    )
  const input = el('input')
  input.type = 'text'
  // shortcut: the caret lands at the end after a redraw, keep the selection too if mid-text edits matter
  input.value = question
  input.addEventListener('input', () => (question = input.value))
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

const SEVERITY = { bug: 'Bug', warning: 'Warning', info: 'Info' } as const

function findingCard(r: Review, f: Finding, inline = false): HTMLElement {
  const setStatus = (status: 'open' | 'dismissed') =>
    request('review.setStatus', { workspaceId: r.workspaceId, id: f.id, status })
  const inDiff = r.files.some((file) => file.path === f.file && file.status !== 'deleted')
  const settled = f.status === 'fixed' || f.status === 'dismissed'
  return el(
    'article',
    `finding ${f.severity} ${f.status}`,
    '',
    el(
      'header',
      '',
      '',
      icon(f.status === 'fixed' ? 'check' : f.severity),
      el('span', 'title', f.title),
      el('span', 'id', f.id)
    ),
    el(
      'div',
      'place',
      '',
      el('span', '', SEVERITY[f.severity]),
      !inline &&
        (inDiff
          ? button(where(f), () => request('review.openFile', { workspaceId: r.workspaceId, path: f.file }), 'link')
          : el('span', '', where(f)))
    ),
    prose('', f.detail),
    f.suggestion && el('div', 'box', '', el('span', 'label', 'Suggested fix'), prose('', f.suggestion)),
    f.note && el('div', 'box', '', el('span', 'label', 'Re-check'), prose('', f.note)),
    el(
      'footer',
      '',
      '',
      f.status === 'open' &&
        r.state === 'ready' &&
        !r.fix &&
        button('Fix with agent', () => request('review.fix', { workspaceId: r.workspaceId, ids: [f.id] }), 'outline', 'wrench'),
      f.status === 'fixing' && el('span', 'working', '', el('span', 'spin'), el('span', '', r.state === 'reviewing' ? 'Being re-checked' : 'An agent is fixing this')),
      askBox(r, `${inline ? 'inline' : 'list'}:${f.id}`, { findingId: f.id }),
      f.status === 'open' && button('Dismiss', () => setStatus('dismissed'), 'ghost'),
      settled && button('Reopen', () => setStatus('open'), 'ghost')
    )
  )
}

// Open info findings are notes: shown, but a review with only notes left is clean.
const BUCKETS: readonly { status: FindingStatus; title: string; notes?: boolean }[] = [
  { status: 'open', title: 'Needs your attention' },
  { status: 'fixing', title: 'Agent is fixing' },
  { status: 'open', title: 'Notes', notes: true },
  { status: 'fixed', title: 'Fixed' },
  { status: 'dismissed', title: 'Dismissed' }
]
const SEVERITY_ORDER = { bug: 0, warning: 1, info: 2 }

/** Placeholder lines where the reviewer's words will be. */
function skeleton(): HTMLElement {
  const box = el('div')
  for (const width of ['92%', '78%', '45%']) {
    const line = el('div', 'skeleton')
    line.style.width = width
    box.append(line)
  }
  return box
}

function findingsView(r: Review): HTMLElement {
  const open = r.findings.filter((f) => f.status === 'open')
  const count = (cls: string, n: number, label: string) => n > 0 && el('span', `chip ${cls}`, label === 'fixed' ? `${n} fixed` : plural(n, label))
  const section = el(
    'section',
    '',
    '',
    el(
      'h2',
      '',
      'Findings',
      count('bug', open.filter((f) => f.severity === 'bug').length, 'bug'),
      count('warning', open.filter((f) => f.severity === 'warning').length, 'warning'),
      count('', open.filter((f) => f.severity === 'info').length, 'note'),
      count('fixed', r.findings.filter((f) => f.status === 'fixed').length, 'fixed')
    )
  )
  if (r.state === 'reviewing' && r.findings.length === 0) section.append(skeleton())
  else if (r.state === 'ready' && open.every((f) => f.severity === 'info') && !r.findings.some((f) => f.status === 'fixing'))
    section.append(el('p', 'clear', '', icon('check'), el('span', '', 'Nothing needs your attention.')))
  for (const bucket of BUCKETS) {
    const found = r.findings
      .filter((f) => f.status === bucket.status && (f.status !== 'open' || (f.severity === 'info') === !!bucket.notes))
      .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    if (found.length > 0)
      section.append(
        fold(
          'bucket',
          `bucket:${bucket.notes ? 'notes' : bucket.status}`,
          [el('span', '', `${bucket.status === 'fixing' && r.state === 'reviewing' ? 'Being re-checked' : bucket.title} (${found.length})`)],
          ...found.map((f) => findingCard(r, f))
        )
      )
  }
  return section
}

function hunkView(r: Review, h: Hunk, showFile: boolean): HTMLElement {
  const rows = el('div', 'rows')
  // Settled findings and ones awaiting a re-check may name lines of an older diff: list only.
  const here = r.findings.filter(
    (f) => r.state === 'ready' && f.file === h.file && f.line && (f.status === 'open' || f.status === 'fixing')
  )
  let o = h.oldStart
  let n = h.newStart
  for (const line of h.lines) {
    const sign = line[0]
    // One number per row, as in Orca's own diff: the new file's, or the old one's for a removed line.
    let no = o
    if (sign !== '+') o++
    if (sign !== '-') no = n++
    rows.append(
      el(
        'div',
        `row ${sign === '+' ? 'add' : sign === '-' ? 'del' : ''}`,
        '',
        el('span', 'no', String(no)),
        el('span', 'sign', sign === ' ' ? '' : sign),
        el('span', 'code', line.slice(1))
      )
    )
    for (const f of here) if (sign !== '-' && f.line === no) rows.append(findingCard(r, f, true))
  }
  return el(
    'div',
    'diff',
    '',
    el(
      'div',
      'diff-head',
      '',
      showFile && icon('file'),
      showFile
        ? button(h.file, () => request('review.openFile', { workspaceId: r.workspaceId, path: h.file }), 'link')
        : el('span', '', `Line ${h.newStart}`),
      askBox(r, `hunk:${h.id}`, { hunkId: h.id })
    ),
    rows
  )
}

const fileLabel = (f: FileDiff): string =>
  `${f.status === 'renamed' && f.from ? `${f.from} -> ` : ''}${f.path}`
const delta = (adds: number, dels: number): Child[] => [el('span', 'adds', `+${adds}`), el('span', 'dels', `-${dels}`)]

function changesView(r: Review): HTMLElement {
  const byId = new Map(r.hunks.map((h) => [h.id, h]))
  const hunksOf = (ids: readonly string[]): Hunk[] => ids.flatMap((id) => byId.get(id) ?? [])
  const section = el('section', '', '', el('h2', '', 'Changes'))
  // Until the reviewer answers there are no groups: show the diff by file meanwhile.
  if (layout === 'guide' && r.groups.length > 0) {
    r.groups.forEach((g, i) =>
      section.append(
        fold(
          'group',
          `group:${i}`,
          [el('span', 'step', `${i + 1}`), el('span', 'title', g.title), el('span', 'count', plural(g.hunks.length, 'hunk'))],
          prose('explain', g.explanation),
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
        'group',
        `file:${f.path}`,
        [icon('file', 'muted'), el('span', 'title path', fileLabel(f)), el('span', 'count', '', el('span', '', f.status), ...delta(f.adds, f.dels))],
        f.skipped && el('p', 'muted', `Not shown (${f.skipped})`),
        ...hunksOf(f.hunks).map((h) => hunkView(r, h, false))
      )
    )
  return section
}

/** What is running, with a spinner and how long it has run; nothing when the review is idle. */
function activityView(r: Review): HTMLElement | null {
  const phase = phaseOf(r)
  const text = phaseText(phase, r.findings)
  if (!text) return null
  const since = phase === 'starting' || phase === 'fixing' ? r.fix?.startedAt : r.startedAt
  const banner = el(
    'div',
    'activity',
    '',
    el('span', 'spin'),
    el('span', 'text', '', el('strong', '', text.title), el('span', 'muted', text.detail))
  )
  banner.setAttribute('role', 'status')
  if (since) {
    // Outside what a screen reader announces: it ticks every second.
    const timer = el('span', 'elapsed muted', elapsed(since))
    timer.dataset.since = String(since)
    timer.setAttribute('aria-hidden', 'true')
    banner.append(timer)
  }
  return banner
}

function headerView(r: Review): HTMLElement {
  const open = r.findings.filter((f) => f.status === 'open')
  const fixable = open.filter((f) => f.severity !== 'info')
  const busy = phaseText(phaseOf(r), r.findings)
  const adds = r.files.reduce((sum, f) => sum + f.adds, 0)
  const dels = r.files.reduce((sum, f) => sum + f.dels, 0)
  const [tone, state] =
    r.state === 'error'
      ? ['danger', 'Review failed']
      : fixable.length > 0
        ? ['warning', plural(fixable.length, 'open finding')]
        : ['success', 'Clear']
  const tab = (name: typeof layout, label: string) => {
    const b = button(label, () => void (layout = name), '')
    b.setAttribute('aria-pressed', String(layout === name))
    return b
  }
  return el(
    'header',
    'top',
    '',
    el(
      'div',
      'top-row',
      '',
      el('h1', '', '', icon('branch', 'muted'), el('span', '', r.branch), icon('arrow', 'muted'), el('span', 'base', r.base)),
      el('span', 'seg', '', tab('guide', 'Guide'), tab('files', 'Files'))
    ),
    el(
      'div',
      'meta',
      '',
      // While something runs, the banner below says so instead.
      !busy && el('span', `pill ${tone}`, '', el('span', 'dot'), el('span', '', state)),
      el('span', '', `Review ${r.round}`),
      el('span', '', plural(r.files.length, 'file')),
      el('span', '', '', ...delta(adds, dels)),
      r.dirty && el('span', '', 'Uncommitted changes'),
      el('span', '', new Date(r.finishedAt ?? r.startedAt).toLocaleString(orca.locale, { dateStyle: 'medium', timeStyle: 'short' }))
    ),
    el(
      'div',
      'actions',
      '',
      r.state === 'ready' &&
        !r.fix &&
        fixable.length > 0 &&
        button(`Fix ${plural(fixable.length, 'finding')} with agent`, () => request('review.fix', { workspaceId: r.workspaceId }), 'primary', 'wrench'),
      r.state !== 'reviewing' && !r.fix && button('Review again', () => request('review.run', { workspaceId: r.workspaceId }), 'outline', 'refresh'),
      askBox(r, 'change', {})
    ),
    activityView(r)
  )
}

const root = el('main')
function render(): void {
  const r = review
  if (!r) {
    root.replaceChildren(el('p', 'muted', 'This file is not a Review Loop review.'))
    return
  }
  const problem = notice || r.error
  root.replaceChildren(
    headerView(r),
    ...(problem ? [el('div', 'notice', '', icon('warning'), el('p', '', problem))] : []),
    el(
      'section',
      '',
      '',
      el('h2', '', 'Overview'),
      r.summary ? prose('', r.summary) : r.state === 'reviewing' ? skeleton() : el('p', 'muted', 'No summary.')
    ),
    findingsView(r),
    changesView(r)
  )
}

document.head.append(el('style', '', CSS))
document.body.append(root)
// Only the timers tick: a redraw every second would wipe a question being typed.
setInterval(() => {
  document.querySelectorAll<HTMLElement>('[data-since]').forEach((timer) => {
    timer.textContent = elapsed(Number(timer.dataset.since))
  })
}, 1000)

/** The diff is set in the font and size of Orca's own file editor. */
function useTypography(t: { cssFontFamily: string; fontSize: number; fontLigatures: boolean }): void {
  document.documentElement.style.setProperty('--code-font', t.cssFontFamily)
  document.documentElement.style.setProperty('--code-size', `${t.fontSize}px`)
  document.documentElement.style.setProperty('--code-ligatures', t.fontLigatures ? 'normal' : 'none')
}
void orca.host.call('editor.readTypography').then(useTypography, () => undefined)
orca.on('editor.typography.changed', useTypography)

orca.document?.onDidChange((doc) => {
  try {
    const parsed: unknown = doc.content.kind === 'text' ? JSON.parse(doc.content.text) : null
    review = (parsed as Review | null)?.schema === SCHEMA ? (parsed as Review) : null
  } catch {
    review = null
  }
  render()
})
