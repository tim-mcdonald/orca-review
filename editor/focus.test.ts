import { assert, test } from 'orca/testing'
import { restoreFocus, snapshotFocus, type FocusedText } from './focus'

class FakeInput {
  readonly dataset: DOMStringMap
  selectionStart: number | null = 0
  selectionEnd: number | null = 0
  selectionDirection: 'forward' | 'backward' | 'none' = 'none'
  focused = false
  selection: [number, number, string] | null = null

  constructor(key: string) {
    this.dataset = { focusKey: key }
  }

  focus(): void {
    this.focused = true
  }

  setSelectionRange(start: number, end: number, direction?: 'forward' | 'backward' | 'none'): void {
    this.selection = [start, end, direction ?? 'none']
  }
}

test('focus capture and restore keep the caret with the same control across a redraw', () => {
  const before = new FakeInput('line:h1:2')
  before.selectionStart = 3
  before.selectionEnd = 7
  before.selectionDirection = 'backward'
  const snapshot = snapshotFocus(before as unknown as HTMLElement)
  assert.deepEqual(snapshot, { key: 'line:h1:2', start: 3, end: 7, direction: 'backward' } satisfies FocusedText)

  const after = new FakeInput('line:h1:2')
  assert.equal(restoreFocus([after as unknown as HTMLElement], snapshot), true)
  assert.equal(after.focused, true)
  assert.deepEqual(after.selection, [3, 7, 'backward'])
})

test('focus restoration does not focus a different or missing control', () => {
  const snapshot = { key: 'line:h1:2', start: 1, end: 1, direction: 'none' as const }
  const other = new FakeInput('change')
  assert.equal(restoreFocus([other as unknown as HTMLElement], snapshot), false)
  assert.equal(other.focused, false)
  assert.equal(restoreFocus([], snapshot), false)
})
