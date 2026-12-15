// The review file's shape and the panel/editor <-> worker contract, read by every surface.

import type { AgentCatalogEntry, AgentModels } from './agent-launch'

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
  skipped?: 'binary' | 'lockfile' | 'large' | 'unreviewed'
  /** Why a file was left unreviewed. */
  unreviewed?: string
  /** A permission-mode change, including when it is the file's only change. */
  modeChange?: { from: string; to: string }
}

export type Group = { title: string; explanation: string; hunks: string[] }

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical'
export type Risk = { level: RiskLevel; explanation: string }
/** Mechanical accounting of what the review input covered; it never trusts the model's self-report. */
export type ReviewCoverage = {
  /** Files in the diff, including skipped ones. */
  files: number
  /** Reviewable hunks after binary/lockfile/large-file exclusion. */
  hunks: number
  /** Hunks whose full text fit in the reviewer prompt. */
  promptHunks: number
  /** Hunks omitted from the prompt by the diff budget; the reviewer was told to read their files itself. */
  deferredHunks: number
  /** Hunks sent in a part of a split review whose reviewer call failed: not reviewed. */
  failedHunks?: number
  /** Binary and lockfile diffs intentionally excluded as review input. */
  excludedFiles: number
  /** Files skipped only because their diff is large: real review input the prompt did not cover. */
  largeFiles: number
  /** Files git or the plugin could not collect at all: real review input the prompt did not cover. */
  unreviewedFiles: number
  /** Files whose permission mode changed; mode metadata is shown to the reviewer even when there is no hunk. */
  modeChanges: number
  /** Changed lines across the diff. */
  changedLines: number
  /** Hunks the reviewer actually placed before missing ones were mechanically grouped; set after its reply. */
  modelGroupedHunks?: number
}
/** A concrete check the reviewer believes would prove or disprove the change; it is advice, not evidence. */
export type VerificationStep = { title: string; command?: string; why: string }
/** The verification command's own result. Unlike the reviewer's opinion, this is objective evidence. */
export type VerificationRun = {
  round: number
  command: string
  status: 'running' | 'passed' | 'failed' | 'error'
  startedAt: number
  finishedAt?: number
  durationMs?: number
  exitCode?: number
  output?: string
  error?: string
}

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
  /** Who raised it when not the reviewer: the person in the review tab, or a thread on the pull request. */
  source?: 'you' | 'pr'
  /** For a thread on the pull request: who wrote it, and its link. */
  author?: string
  url?: string
  /** Sent to the pull request in a review: never sent a second time. */
  posted?: boolean
}

/** The workspace's GitHub pull request or GitLab merge request, as last read. */
export type PullRequest = {
  number: number
  title: string
  url: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  author: string
  /** The branch it merges into. */
  base: string
  headSha: string
  decision: 'approved' | 'changes_requested' | 'review_required' | ''
  checks: { passing: number; failing: number; pending: number }
  /** The signed-in GitHub user wrote it: GitHub takes only a comment review from them. */
  mine: boolean
  /** A GitLab merge request: its other two diff refs (the third is `headSha`), which a comment on a line names. */
  gitlab?: { base: string; start: string }
}
export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'

export type Review = {
  schema: typeof SCHEMA
  workspaceId: string
  branch: string
  base: string
  baseSha: string
  headSha: string
  /** Uncommitted changes were part of the diff. */
  dirty: boolean
  /** The workspace's HEAD when last looked at: not `headSha` once commits landed after the review. */
  headNow?: string
  pr?: PullRequest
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
  /** The reviewer's merge-risk judgment, when it gave one. */
  risk?: Risk
  /** Mechanical coverage of the review input and output grouping. */
  coverage?: ReviewCoverage
  /** What the reviewer thinks should be run or inspected before trusting the change. */
  verificationPlan?: VerificationStep[]
  /** The configured verification command's latest run for this review round. */
  verification?: VerificationRun
  /** The agent fixing findings now; cleared when it finishes and the re-check starts. */
  fix?: { terminalId: string; ids: string[]; round: number; working: boolean; startedAt?: number }
  nextFinding: number
}


/** Agent/model choices Orca's host API can offer for one workspace; unsupported on older Orcas. */
export type AgentOptions = {
  supported: boolean
  agents: AgentCatalogEntry[]
  /** Model catalogs by requested agent id. */
  models: Record<string, AgentModels>
}

/** Reviewers whose read access is a blocklist, not a confinement to the workspace; the panel warns about them. */
export const UNCONFINED_REVIEWERS: readonly string[] = ['devin']

/** What the sidebar panel shows for the focused workspace. */
export type PanelState = {
  workspace: { id: string; name: string } | null
  review: Pick<Review, 'state' | 'error' | 'branch' | 'base' | 'round' | 'summary' | 'findings' | 'pr' | 'verification' | 'coverage'> & {
    phase: Phase
    /** Which part of a review split into several reviewer calls is being read. */
    progress?: string
    /** Set when the review file failed integrity checks and was ignored; says why. */
    reviewRejected?: string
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
    /** Stops tracking the fixing agent, closes its terminal when this Orca can, and reopens its findings. */
    'review.cancelFix': { input: { workspaceId?: string }; output: { ok: boolean } }
    /** Launches an agent with a question about the change, a finding or a hunk, and focuses it. */
    'review.ask': {
      input: { workspaceId: string; question: string; findingId?: string; hunkId?: string }
      output: { terminalId: string }
    }
    'review.setStatus': {
      input: { workspaceId: string; id: string; status: 'open' | 'dismissed' }
      output: { ok: boolean }
    }
    /** Opens a changed file in Orca's own editor, at `line` when given. */
    'review.openFile': { input: { workspaceId: string; path: string; line?: number }; output: { ok: boolean } }
    /** Reads the pull request and HEAD again: state, checks, new commits, unresolved threads. */
    'review.refresh': { input: { workspaceId: string }; output: { ok: boolean } }
    /** Adds the person's own comment on a line the diff shows. */
    'review.comment': {
      input: { workspaceId: string; hunkId: string; line: number; text: string }
      output: { id: string }
    }
    /** Submits a review to the pull or merge request with the findings named, on their lines when they match what was pushed. */
    'review.submit': {
      input: { workspaceId: string; event: ReviewEvent; body: string; ids: string[] }
      output: { url: string; inline: number }
    }
    /** Shows or hides Orca's own Checks panel. */
    'review.checks': { output: { ok: boolean } }
    /** Reads Orca's installed-agent catalog and model choices for launch preference pickers. */
    'review.agentOptions': {
      input: { workspaceId: string; agents?: string[] }
      output: AgentOptions
    }
    'review.state': { output: PanelState }
  }
  interface PluginPanelEvents {
    /** A workspace's review file changed. */
    'review.changed': { workspaceId: string }
  }
}
