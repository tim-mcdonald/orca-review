// The review tab. It only draws the review file: every action is a request to the worker, which
// rewrites the file, and Orca hands the new document back. Text from the review is always set
// as text, never as HTML: the reviewer's words and the diff are untrusted.
import { coverageGaps, fixTargets, inlineOk, phaseOf, phaseText, postable, postPreview, prNoun, prRef } from '../src/guide'
import { canonicalJson, integrityStorageKey } from '../src/integrity'
import { restoreFocus, snapshotFocus } from './focus'
import { hmacSha256 } from './hmac'
import {
  SCHEMA,
  type FileDiff,
  type Finding,
  type FindingStatus,
  type Hunk,
  type PullRequest,
  type Review,
  type ReviewEvent
} from '../src/protocol'
import { icon, type IconName } from './icons'
import { CSS } from './style'

let review: Review | null = null
let layout: 'guide' | 'files' = 'guide'
/** Groups, files and buckets the person folded; kept across redraws. */
const folded = new Set<string>(['bucket:fixed', 'bucket:dismissed'])
/** Default-collapsed details the person opened; kept across redraws. */
const opened = new Set<string>()
/** The finding, hunk or "change" whose question box is open. */
let asking = ''
/** What is typed in that box so far: every redraw builds a new input. */
let question = ''
let notice = ''
/** Why a review file that exists is not shown (failed verification, missing key), or ''. */
let rejection = ''
/** The notice is good news (a review was sent), not a refusal. */
let good = false
/** The review being written for the pull request, or null. Kept here: every save redraws the tab. */
let form: { event: ReviewEvent; body: string; ids: Set<string> } | null = null
/** A control opened by the person, to focus once when it first appears. Redraws restore focus instead. */
let focusWanted = ''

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
    good = false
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

function closedFold(cls: string, key: string, summary: Child[], ...body: Child[]): HTMLElement {
  const d = el('details', cls, '', el('summary', '', '', icon('chevron', 'chev'), ...summary), ...body)
  d.open = opened.has(key)
  d.addEventListener('toggle', () => (d.open ? opened.add(key) : opened.delete(key)))
  return d
}

const request = orca.plugin.request.bind(orca.plugin)

type StoredReview = Review & { integrity?: string }

type Trust = { review: Review; problem?: undefined } | { review: null; problem: string }

/** Workspace of the last review this tab verified: the frame is not told its workspace, so a later file may not switch it. */
let pinnedWorkspace = ''

/** The review file is inside the workspace, so the tab verifies the worker's tag before drawing it. */
async function trustedReview(stored: StoredReview): Promise<Trust> {
  const bad = (problem: string): Trust => ({ review: null, problem })
  if (typeof stored.integrity !== 'string' || typeof stored.workspaceId !== 'string') return bad('This review file is unsigned, so it is not shown. Run the review again.')
  const secret = await orca.storage.get(integrityStorageKey(stored.workspaceId)).catch(() => null)
  if (typeof secret !== 'string') return bad('The key that signs this review is missing, so it is not shown. Run the review again.')
  const { integrity, ...unsigned } = stored
  if ((await hmacSha256(secret, canonicalJson(unsigned))) !== integrity) return bad('This review file failed verification (it was edited or is corrupt), so it is not shown. Run the review again.')
  if (pinnedWorkspace && pinnedWorkspace !== stored.workspaceId) return bad('This review belongs to a different workspace, so it is not shown.')
  if (review && review.workspaceId === stored.workspaceId && stored.round < review.round) return bad('This review file is older than the one shown, so it was ignored.')
  pinnedWorkspace = stored.workspaceId
  return { review: unsigned as Review }
}
const where = (f: Finding): string => (f.line ? `${f.file}:${f.line}` : f.file)
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

function elapsed(since: number): string {
  const s = Math.max(0, Math.round((Date.now() - since) / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}

/** The one-line box that is open now (`asking` names it): Enter sends, Escape closes. */
function inputBox(key: string, placeholder: string, label: string, send: (text: string) => unknown): HTMLElement {
  const input = el('input')
  input.type = 'text'
  input.dataset.focusKey = key
  input.value = question
  input.addEventListener('input', () => (question = input.value))
  input.placeholder = placeholder
  input.setAttribute('aria-label', label)
  const go = () =>
    act(async () => {
      await send(input.value)
      asking = ''
    })
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void go()
    if (e.key === 'Escape') void act(() => void (asking = ''))
  })
  if (focusWanted === key) {
    focusWanted = ''
    queueMicrotask(() => input.focus())
  }
  return el('span', 'ask', '', input, button('Send', go))
}

const openBox = (key: string) => (): void => {
  asking = key
  question = ''
  focusWanted = key
}

/** A question box that launches an agent in the workspace with the context named. */
function askBox(r: Review, key: string, target: { findingId?: string; hunkId?: string }): HTMLElement {
  if (asking !== key) return button('Ask agent', openBox(key), 'ghost', 'ask')
  return inputBox(key, 'Ask about this, then press Enter', 'Question for the agent', (asked) =>
    request('review.ask', { workspaceId: r.workspaceId, question: asked, ...target })
  )
}

/** Needs the click or key press it is called from. */
const openUrl = (url: string): unknown => orca.shell?.openExternal(url)

const SEVERITY = { bug: 'Bug', warning: 'Warning', info: 'Info' } as const

function findingCard(r: Review, f: Finding, inline = false): HTMLElement {
  const setStatus = (status: 'open' | 'dismissed') =>
    request('review.setStatus', { workspaceId: r.workspaceId, id: f.id, status })
  const inDiff = r.files.some((file) => file.path === f.file && file.status !== 'deleted')
  const settled = f.status === 'fixed' || f.status === 'dismissed'
  const openFile = () => request('review.openFile', { workspaceId: r.workspaceId, path: f.file, ...(f.line ? { line: f.line } : {}) })
  return el(
    'article',
    `finding ${f.severity} ${f.status} ${f.source ? 'said' : ''}`,
    '',
    el(
      'header',
      '',
      '',
      icon(f.status === 'fixed' ? 'check' : f.source ? 'ask' : f.severity),
      el('span', 'title', f.title),
      el('span', 'id', f.id)
    ),
    el(
      'div',
      'place',
      '',
      el('span', '', f.source === 'you' ? 'Your comment' : f.source === 'pr' ? `Comment by ${f.author}` : SEVERITY[f.severity]),
      !inline && (inDiff ? button(where(f), openFile, 'link') : el('span', '', where(f))),
      f.url && button('open thread', () => openUrl(f.url ?? ''), 'link'),
      f.posted && el('span', '', 'Sent with a review')
    ),
    f.detail && prose('', f.detail),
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

const VERIFY_LABEL = { running: 'Verification running', passed: 'Verification passed', failed: 'Verification failed', error: 'Verification error' } as const

function verificationView(r: Review): HTMLElement | null {
  const v = r.verification
  const plan = r.verificationPlan ?? []
  const gaps = coverageGaps(r.coverage)
  if (!v && plan.length === 0 && gaps.length === 0) return null
  const section = el('section', 'decision', '', el('h2', '', 'Evidence'))
  if (r.coverage && gaps.length > 0)
    section.append(
      el(
        'div',
        'verify warning',
        '',
        icon('warning'),
        el(
          'div',
          'verify-main',
          '',
          el('strong', '', 'Coverage needs care'),
          el('span', 'muted', gaps.join(' · ')),
          el(
            'span',
            'muted',
            `${r.coverage.promptHunks}/${r.coverage.hunks} hunks in the prompt${r.coverage.excludedFiles > 0 ? ` · ${r.coverage.excludedFiles} binary/lockfile excluded` : ''}`
          )
        )
      )
    )
  if (v) {
    const output = v.output || v.error
    section.append(
      el(
        'div',
        `verify ${v.status}`,
        '',
        v.status === 'running' ? el('span', 'spin') : icon(v.status === 'passed' ? 'check' : 'warning'),
        el(
          'div',
          'verify-main',
          '',
          el('strong', '', VERIFY_LABEL[v.status]),
          el('code', '', v.command),
          el(
            'span',
            'muted',
            [
              v.exitCode !== undefined ? `exit ${v.exitCode}` : '',
              v.durationMs !== undefined ? `${(v.durationMs / 1000).toFixed(1)}s` : '',
              v.status === 'running' ? 'running now' : ''
            ]
              .filter(Boolean)
              .join(' · ')
          )
        )
      )
    )
    if (output)
      section.append(
        closedFold(
          'verify-output',
          `verify-output:${r.round}`,
          [el('span', '', v.error ? 'Error' : 'Output')],
          el('pre', 'output', output)
        )
      )
  }
  if (plan.length > 0)
    section.append(
      closedFold(
        'proof-plan',
        'proof-plan',
        [el('span', '', 'Suggested checks')],
        el(
          'div',
          'proof-body',
          '',
          el('p', 'proof-note', 'Reviewer suggestions are advice, not evidence.'),
          ...plan.map((step) => {
            const command = step.command
            return el('div', 'proof-step', '', el('strong', '', step.title), command && el('code', '', command), prose('', step.why))
          })
        )
      )
    )
  return section
}

function readinessView(r: Review): HTMLElement | null {
  if (!r.risk) return null
  return el(
    'section',
    'decision',
    '',
    el('h2', '', 'Decision'),
    el(
      'div',
      'decision-grid',
      '',
      el(
        'div',
        `risk ${r.risk.level}`,
        '',
        el('span', 'label', 'Merge risk'),
        el('strong', '', r.risk.level),
        r.risk.explanation && prose('', r.risk.explanation)
      )
    )
  )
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
    // A line of the new file takes a comment: its number is the button.
    const number = el(sign === '-' ? 'span' : 'button', 'no', String(no))
    const key = `line:${h.id}:${no}`
    if (number instanceof HTMLButtonElement) {
      number.type = 'button'
      number.title = `Comment on line ${no}`
      number.setAttribute('aria-label', number.title)
      number.addEventListener('click', () => void act(openBox(key)))
    }
    rows.append(
      el(
        'div',
        `row ${sign === '+' ? 'add' : sign === '-' ? 'del' : ''}`,
        '',
        number,
        el('span', 'sign', sign === ' ' ? '' : sign),
        el('span', 'code', line.slice(1))
      )
    )
    if (sign === '-') continue
    for (const f of here) if (f.line === no) rows.append(findingCard(r, f, true))
    if (asking === key)
      rows.append(
        el('div', 'line-box', '', inputBox(key, 'Comment on this line, then press Enter', `Comment on line ${no}`, (text) =>
          request('review.comment', { workspaceId: r.workspaceId, hunkId: h.id, line: no, text })
        ))
      )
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
        ? button(h.file, () => request('review.openFile', { workspaceId: r.workspaceId, path: h.file, line: h.newStart }), 'link')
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

const PR_STATE = { open: ['success', 'Open'], draft: ['', 'Draft'], merged: ['', 'Merged'], closed: ['danger', 'Closed'] } as const
const DECISION = { approved: ['fixed', 'Approved'], changes_requested: ['bug', 'Changes requested'], review_required: ['', 'Review required'] } as const
const reviewable = (pr: PullRequest | undefined): pr is PullRequest => pr?.state === 'open' || pr?.state === 'draft'

/** The pull or merge request, as Orca's own review tab and Checks panel show it in full. */
function prView(r: Review, pr: PullRequest): HTMLElement {
  const { passing, failing, pending } = pr.checks
  const total = passing + failing + pending
  const checks = button(
    failing > 0 ? `${failing} of ${plural(total, 'check')} failing` : pending > 0 ? `${plural(pending, 'check')} running` : `${plural(total, 'check')} passed`,
    () => request('review.checks'),
    'ghost'
  )
  checks.title = "Show or hide Orca's Checks panel"
  const refresh = button('Refresh', () => request('review.refresh', { workspaceId: r.workspaceId }), 'ghost', 'refresh')
  refresh.title = `Read the ${prNoun(pr)} again (n)`
  return el(
    'div',
    'pr',
    '',
    icon('pr', 'muted'),
    button(`${prRef(pr)} ${pr.title}`, () => openUrl(pr.url), 'link plain'),
    el('span', `pill ${PR_STATE[pr.state][0]}`, '', el('span', 'dot'), el('span', '', PR_STATE[pr.state][1])),
    pr.decision && el('span', `chip ${DECISION[pr.decision][0]}`, DECISION[pr.decision][1]),
    total > 0 && checks,
    refresh
  )
}

const newForm = (r: Review, event: ReviewEvent): NonNullable<typeof form> => ({
  event,
  body: '',
  // Bugs, warnings and the person's own comments go by default; notes are there to tick.
  ids: new Set(postable(r).filter((f) => f.severity !== 'info').map((f) => f.id))
})

const openForm = (r: Review, event: ReviewEvent): void => {
  form = newForm(r, event)
  if (!asking) focusWanted = 'review-body'
}

const EVENTS: readonly (readonly [ReviewEvent, string])[] = [
  ['COMMENT', 'Comment'],
  ['APPROVE', 'Approve'],
  ['REQUEST_CHANGES', 'Request changes']
]

/** The review to send: its kind, the person's words, and the findings to carry. */
function formView(r: Review, pr: PullRequest, draft: NonNullable<typeof form>): HTMLElement {
  const submit = () =>
    act(async () => {
      const sent = await request('review.submit', { workspaceId: r.workspaceId, event: draft.event, body: draft.body, ids: [...draft.ids] })
      form = null
      notice = sent.inline > 0 ? `Review sent, with ${plural(sent.inline, 'comment')} on their lines.` : 'Review sent.'
      good = true
    })
  const body = el('textarea')
  body.value = draft.body
  body.placeholder = 'What should the author know?'
  body.setAttribute('aria-label', 'Review summary')
  body.dataset.focusKey = 'review-body'
  body.addEventListener('input', () => (draft.body = body.value))
  body.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit()
    if (e.key === 'Escape') void act(() => void (form = null))
  })
  if (focusWanted === 'review-body') {
    focusWanted = ''
    queueMicrotask(() => body.focus())
  }
  const choices = postable(r).map((f) => {
    const box = el('input')
    box.type = 'checkbox'
    box.checked = draft.ids.has(f.id)
    box.addEventListener('change', () => (box.checked ? draft.ids.add(f.id) : draft.ids.delete(f.id)))
    return el(
      'label',
      'choice',
      '',
      box,
      icon(f.source ? 'ask' : f.severity, 'muted'),
      el(
        'span',
        'choice-main',
        '',
        el('span', '', '', el('span', 'title', f.title), el('span', 'muted', where(f))),
        // This is the exact Markdown the ticked choice contributes under the person's name.
        el('span', 'choice-detail', postPreview(r, f))
      )
    )
  })
  return el(
    'section',
    'form',
    '',
    el(
      'span',
      'seg',
      '',
      // GitHub takes only comments from a pull request's author.
      ...EVENTS.filter(([event]) => !pr.mine || event === 'COMMENT').map(([event, label]) => {
        const b = button(label, () => void (draft.event = event), '')
        b.setAttribute('aria-pressed', String(draft.event === event))
        return b
      })
    ),
    body,
    ...choices,
    choices.length > 0 &&
      el(
        'p',
        'muted',
        inlineOk(r)
          ? `Ticked findings go on their lines of the ${prNoun(pr)}, under your name${pr.gitlab ? ', each as its own thread' : ''}.`
          : 'This workspace is not exactly what was pushed (uncommitted changes, or commits not pushed or not pulled), so ticked findings go in the review text with their file and line.'
      ),
    el('div', 'form-end', '', button(`Send to ${prRef(pr)}`, submit, 'primary'), button('Cancel', () => void (form = null), 'ghost'))
  )
}

function headerView(r: Review): HTMLElement {
  const open = r.findings.filter((f) => f.status === 'open')
  const fixable = open.filter((f) => f.severity !== 'info')
  const toFix = fixTargets(r).length
  const busy = phaseText(phaseOf(r), r.findings)
  const gaps = coverageGaps(r.coverage)
  const adds = r.files.reduce((sum, f) => sum + f.adds, 0)
  const dels = r.files.reduce((sum, f) => sum + f.dels, 0)
  const [tone, state] =
    r.state === 'error'
      ? ['danger', 'Review failed']
      : fixable.length > 0
        ? ['warning', plural(fixable.length, 'open finding')]
        : r.verification?.status === 'failed' || r.verification?.status === 'error'
          ? ['danger', 'Verification failed']
          : gaps.length > 0
            ? ['warning', 'Partial review']
            : r.verification?.status === 'running'
              ? ['accent', 'Verifying']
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
    r.pr && prView(r, r.pr),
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
        toFix > 0 &&
        button(`Fix ${plural(toFix, 'finding')} with agent`, () => request('review.fix', { workspaceId: r.workspaceId }), 'primary', 'wrench'),
      r.fix && button('Cancel fix', () => request('review.cancelFix', { workspaceId: r.workspaceId }), 'outline', 'close'),
      r.state !== 'reviewing' && !r.fix && button('Review again', () => request('review.run', { workspaceId: r.workspaceId }), 'outline', 'refresh'),
      reviewable(r.pr) && !form && button(`Review ${prNoun(r.pr)}`, () => void openForm(r, 'COMMENT'), 'outline', 'pr'),
      askBox(r, 'change', {})
    ),
    activityView(r)
  )
}

let synced = false
const root = el('main')
function render(): void {
  const focused = snapshotFocus(document.activeElement)
  const restore = (): void => {
    restoreFocus(Array.from(root.querySelectorAll('[data-focus-key]')), focused)
  }
  const r = review
  if (!r) {
    root.replaceChildren(rejection ? el('div', 'notice', '', icon('warning'), el('p', '', rejection)) : el('p', 'muted', 'This file is not a Review Loop review.'))
    restore()
    return
  }
  const problem = notice || rejection || r.error
  // Commits landed after the review: its lines and findings are about older code.
  const moved = r.state !== 'reviewing' && !r.fix && r.headNow && r.headNow !== r.headSha
  const readiness = readinessView(r)
  const evidence = verificationView(r)
  root.replaceChildren(
    headerView(r),
    ...(problem ? [el('div', notice && good ? 'notice good' : 'notice', '', icon(notice && good ? 'check' : 'warning'), el('p', '', problem))] : []),
    ...(moved
      ? [
          el(
            'div',
            'notice news',
            '',
            icon('info'),
            el('p', '', 'This branch has new commits since this review.'),
            button('Review again', () => request('review.run', { workspaceId: r.workspaceId }), 'outline', 'refresh')
          )
        ]
      : []),
    ...(form && reviewable(r.pr) ? [formView(r, r.pr, form)] : []),
    el(
      'section',
      '',
      '',
      el('h2', '', 'Overview'),
      r.summary ? prose('', r.summary) : r.state === 'reviewing' ? skeleton() : el('p', 'muted', 'No summary.')
    ),
    ...(readiness ? [readiness] : []),
    ...(evidence ? [evidence] : []),
    findingsView(r),
    changesView(r)
  )
  restore()
}

document.head.append(el('style', '', CSS))
document.body.append(root)
// Only the timers tick: a redraw every second would wipe a question being typed.
setInterval(() => {
  document.querySelectorAll<HTMLElement>('[data-since]').forEach((timer) => {
    timer.textContent = elapsed(Number(timer.dataset.since))
  })
}, 1000)

// Devin Review's keys: approve, request changes, comment, and load what is new.
document.addEventListener('keydown', (e) => {
  const r = review
  if (!r || e.metaKey || e.ctrlKey || e.altKey || (e.target as Element | null)?.closest?.('input, textarea')) return
  const kind = ({ a: 'APPROVE', r: 'REQUEST_CHANGES', c: 'COMMENT' } as const)[e.key]
  if (e.key === 'n') void act(() => request('review.refresh', { workspaceId: r.workspaceId }))
  // An open form keeps its words and ticks: the key changes only its kind.
  else if (kind && reviewable(r.pr) && (kind === 'COMMENT' || !r.pr.mine))
    void act(() => void (form ? (form.event = kind) : openForm(r, kind)))
})

/** The diff is set in the font and size of Orca's own file editor. */
function useTypography(t: { cssFontFamily: string; fontSize: number; fontLigatures: boolean }): void {
  document.documentElement.style.setProperty('--code-font', t.cssFontFamily)
  document.documentElement.style.setProperty('--code-size', `${t.fontSize}px`)
  document.documentElement.style.setProperty('--code-ligatures', t.fontLigatures ? 'normal' : 'none')
}
void orca.host.call('editor.readTypography').then(useTypography, () => undefined)
orca.on('editor.typography.changed', useTypography)

let documentTurn = 0
orca.document?.onDidChange((doc) => {
  const turn = ++documentTurn
  let stored: StoredReview | null = null
  try {
    const parsed: unknown = doc.content.kind === 'text' ? JSON.parse(doc.content.text) : null
    stored = (parsed as StoredReview | null)?.schema === SCHEMA ? (parsed as StoredReview) : null
  } catch {
    stored = null
  }
  // Never assign unverified workspace content. The review already on screen was verified, so it
  // may stay there while its replacement is checked; a malformed or forged replacement clears it.
  if (!stored) {
    review = null
    rejection = ''
    render()
    return
  }
  void trustedReview(stored).then((trusted) => {
    if (turn !== documentTurn) return
    // A rollback keeps the newer review on screen; every other rejection clears it.
    if (trusted.review || !review || review.workspaceId !== stored.workspaceId) review = trusted.review
    rejection = trusted.problem ?? ''
    render()
    // Once per tab: the pull request and HEAD may have moved since the file was written.
    if (review && review.state !== 'reviewing' && !synced) {
      synced = true
      void request('review.refresh', { workspaceId: review.workspaceId }).catch(() => undefined)
    }
  })
})
