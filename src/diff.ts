// `git diff` output as files and hunks. These are the review's facts: the agent only refers to
// hunks by id, it never supplies diff text.
import type { FileDiff, Hunk } from './protocol'

export const LOCKFILE =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|\.terraform\.lock\.hcl)$/
/** A file with more changed lines than this is listed, not shown. */
export const MAX_CHANGED_LINES = 1500

export function parseDiff(patch: string): { files: FileDiff[]; hunks: Hunk[] } {
  const files: FileDiff[] = []
  const byFile = new Map<FileDiff, Hunk[]>()
  let file: FileDiff | undefined
  let hunk: Hunk | undefined
  // Lines the current hunk still owes, from its header: body lines are told from headers by
  // count, so a removed line that reads "-- foo" is never taken for a "--- a/path" header.
  let oldLeft = 0
  let newLeft = 0

  for (const line of patch.split('\n')) {
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      const sign = line[0]
      if (sign === '\\') continue // "\ No newline at end of file"
      if (sign === '+') newLeft--
      else if (sign === '-') oldLeft--
      else {
        oldLeft--
        newLeft--
      }
      hunk.lines.push(sign === '+' || sign === '-' ? line : ` ${line.slice(1)}`)
      if (file && sign === '+') file.adds++
      if (file && sign === '-') file.dels++
      continue
    }
    if (line.startsWith('diff --git ')) {
      // shortcut: a path git quotes (control characters, quotes) keeps its quoting; decode it
      // here if such a file ever needs reviewing.
      const names = /^diff --git a\/(.*) b\/(.*)$/.exec(line)
      file = { path: names?.[2] ?? line.slice(11), status: 'modified', adds: 0, dels: 0, hunks: [] }
      files.push(file)
      byFile.set(file, [])
      hunk = undefined
      continue
    }
    if (!file) continue
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (header) {
      oldLeft = Number(header[2] ?? 1)
      newLeft = Number(header[4] ?? 1)
      hunk = { id: '', file: file.path, oldStart: Number(header[1]), newStart: Number(header[3]), lines: [] }
      byFile.get(file)?.push(hunk)
    } else if (line.startsWith('old mode ')) {
      const change = file.modeChange ?? { from: '', to: '' }
      change.from = line.slice(9).trim()
      file.modeChange = change
    } else if (line.startsWith('new mode ')) {
      const change = file.modeChange ?? { from: '', to: '' }
      change.to = line.slice(9).trim()
      file.modeChange = change
    } else if (line.startsWith('new file mode')) file.status = 'added'
    else if (line.startsWith('deleted file mode')) file.status = 'deleted'
    else if (line.startsWith('rename from ')) {
      file.status = 'renamed'
      file.from = line.slice(12)
    } else if (line.startsWith('rename to ')) file.path = line.slice(10)
    else if (line.startsWith('+++ b/')) file.path = line.slice(6).replace(/\t$/, '')
    else if (line.startsWith('--- a/') && file.status === 'deleted') file.path = line.slice(6).replace(/\t$/, '')
    else if (line.startsWith('Binary files ') || line === 'GIT binary patch') file.skipped = 'binary'
  }

  const hunks: Hunk[] = []
  for (const f of files) {
    if (f.modeChange && (!f.modeChange.from || !f.modeChange.to || f.modeChange.from === f.modeChange.to)) delete f.modeChange
    if (!f.skipped && LOCKFILE.test(f.path)) f.skipped = 'lockfile'
    if (!f.skipped && f.adds + f.dels > MAX_CHANGED_LINES) f.skipped = 'large'
    if (f.skipped) continue
    for (const h of byFile.get(f) ?? []) {
      h.id = `h${hunks.length + 1}`
      h.file = f.path
      f.hunks.push(h.id)
      hunks.push(h)
    }
  }
  return { files, hunks }
}

/** The new-file line numbers a hunk shows (added and context lines). */
export function newLines(hunk: Hunk): number[] {
  const out: number[] = []
  let n = hunk.newStart
  for (const line of hunk.lines) if (line[0] !== '-') out.push(n++)
  return out
}
