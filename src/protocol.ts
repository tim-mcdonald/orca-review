// The review file's shape and the panel/editor <-> worker contract, read by every surface.

export const SCHEMA = 'review-loop/v1'
/** Inside the workspace so `editor.open` can show it; under `.orca/`, which Orca's dev watcher skips. */
export const REVIEW_DIR = '.orca/review-loop'
export const REVIEW_FILE = `${REVIEW_DIR}/review.orcareview.json`

export type Severity = 'bug' | 'warning' | 'info'
export type FindingStatus = 'open' | 'fixing' | 'fixed' | 'dismissed'
/** What is running for a review: the first read, the re-check after a fix, or the fixing agent. */
export type Phase = 'reviewing' | 'rechecking' | 'starting' | 'fixing' | 'idle'

/** `lines` keep git's prefix: ' ' context, '+' added, '-' removed. */
export type Hunk = { id: string; file: string; oldStart: number; newStart: number; lines: string[] }

export type FileDiff = {
  path: string
  status: 'added' | 'deleted' | 'modified' | 'renamed'
  from?: string
  adds: number
  dels: number
  /** Hunk ids, empty when `skipped`. */
  hunks: string[]
  /** Why the file's hunks are not in the review. */
  skipped?: 'binary' | 'lockfile' | 'large'
}

export type Group = { title: string; explanation: string; hunks: string[] }

export type Finding = {
  id: string
  severity: Severity
  title: string
  detail: string
  suggestion?: string
  file: string
  /** A line of the new file that is inside a hunk; absent for a whole-file finding. */
  line?: number
  status: FindingStatus
  /** What the reviewer said when it re-checked this finding. */
  note?: string
}

export type Review = {
  schema: typeof SCHEMA
  workspaceId: string
  branch: string
  base: string
  baseSha: string
  headSha: string
  /** Uncommitted changes were part of the diff. */
  dirty: boolean
  state: 'reviewing' | 'ready' | 'error'
  error?: string
  startedAt: number
  finishedAt?: number
  /** How many times this branch has been reviewed. */
  round: number
  summary: string
  files: FileDiff[]
  hunks: Hunk[]
  /** The diff in reading order; every hunk is in exactly one group. */
  groups: Group[]
  findings: Finding[]
  /** The agent fixing findings now; cleared when it finishes and the re-check starts. */
  fix?: { terminalId: string; ids: string[]; round: number; working: boolean; startedAt?: number }
  nextFinding: number
}

/** What the sidebar panel shows for the focused workspace. */
export type PanelState = {
  workspace: { id: string; name: string } | null
  review: Pick<Review, 'state' | 'error' | 'branch' | 'base' | 'round' | 'summary' | 'findings'> & {
    phase: Phase
  } | null
}

declare module 'orca' {
  interface PluginRequests {
    /** Reviews a workspace's diff (the focused one when no id is given) and opens the review tab. */
    'review.run': { input: { workspaceId?: string }; output: { ok: boolean } }
    /** Opens the review tab, or starts a review when the workspace has none. */
    'review.open': { input: { workspaceId?: string }; output: { ok: boolean } }
    /** Launches an agent on the open findings (`ids`, or every open bug and warning). */
    'review.fix': { input: { workspaceId?: string; ids?: string[] }; output: { terminalId: string } }
    /** Launches an agent with a question about the change, a finding or a hunk, and focuses it. */
    'review.ask': {
      input: { workspaceId: string; question: string; findingId?: string; hunkId?: string }
      output: { terminalId: string }
    }
    'review.setStatus': {
      input: { workspaceId: string; id: string; status: 'open' | 'dismissed' }
      output: { ok: boolean }
    }
    /** Opens a changed file in Orca's own editor. */
    'review.openFile': { input: { workspaceId: string; path: string }; output: { ok: boolean } }
    'review.state': { output: PanelState }
  }
  interface PluginPanelEvents {
    /** A workspace's review file changed. */
    'review.changed': { workspaceId: string }
  }
}
