/** A text control's identity and selection, captured before a redraw replaces it. */
export type FocusedText = {
  key: string
  start: number | null
  end: number | null
  direction: 'forward' | 'backward' | 'none'
}

const keyOf = (element: Element): string | undefined => {
  const key = (element as Partial<HTMLElement>).dataset?.focusKey
  return typeof key === 'string' && key ? key : undefined
}

/** The focused text control, or null when focus is anywhere else. */
export function snapshotFocus(active: Element | null): FocusedText | null {
  if (!active) return null
  const key = keyOf(active)
  if (!key) return null
  const control = active as Partial<HTMLInputElement>
  const direction = control.selectionDirection
  return {
    key,
    start: typeof control.selectionStart === 'number' ? control.selectionStart : null,
    end: typeof control.selectionEnd === 'number' ? control.selectionEnd : null,
    direction: direction === 'forward' || direction === 'backward' ? direction : 'none'
  }
}

/** Focus the same control in a newly drawn tree; false when the redraw no longer has it. */
export function restoreFocus(candidates: Iterable<Element>, snapshot: FocusedText | null): boolean {
  if (!snapshot) return false
  for (const candidate of candidates) {
    if (keyOf(candidate) !== snapshot.key) continue
    const control = candidate as HTMLInputElement
    control.focus()
    if (typeof control.setSelectionRange === 'function' && snapshot.start !== null && snapshot.end !== null)
      control.setSelectionRange(snapshot.start, snapshot.end, snapshot.direction)
    return true
  }
  return false
}
