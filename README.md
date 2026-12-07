# Review Loop

An [Orca](https://github.com/stablyai/orca) plugin that reviews a workspace's changes before they
become a PR, in the style of Devin Review: a read-only agent groups the diff in reading order,
explains each group and flags bugs. You send findings to an agent to fix, and they are re-checked
when it finishes.

It reviews the focused workspace's branch against its base branch, uncommitted and new files
included, so it works the same for GitHub and GitLab repositories and needs no PR.

## What you get

- **Review tab** (a full-width editor tab): an overview of what the change does, the findings, and
  the diff as a guide (related hunks grouped across files, in reading order, each group explained)
  or by file. Findings also show under the line they are about.
- **Findings** as bug, warning or info, sorted into Needs your attention, Agent is fixing, Fixed
  and Dismissed.
- **Fix with agent**: launches an agent in the workspace on one finding or on every open bug and
  warning. When the agent finishes, the change is reviewed again and each finding is marked fixed
  or left open. Fix rounds (Settings) lets that repeat on its own, up to 5 rounds.
- **Ask agent**: on the change, a finding or a hunk. It starts an agent in the workspace with that
  context and your question, and focuses its terminal.
- **Review panel** in the right sidebar, a status bar item for the focused workspace, and three
  palette commands: review this workspace's changes, open review, fix open findings.

## Requirements

Orca 1.4.259 or newer, `git`, and Claude Code (`claude`) installed and signed in. The workspace
must be on this computer.

## Load it

```sh
orca plugin dev load .     # prints the access it needs and the command to approve it
```

Then run **Review Loop: Review this workspace's changes** from the command palette, or press
**Review changes** in the Review panel.

## How it works

1. The worker runs `git diff` against the merge base with the base branch (the remote's default
   branch unless you set one) and adds untracked files. Lockfiles, binary files and files with more
   than 1,500 changed lines are listed but not shown.
2. It asks Claude Code, headless, in the workspace: `claude -p` with only `Read`, `Grep` and
   `Glob`, no shell, no MCP servers, no hooks or project settings, no saved session.
3. The reply is checked against the diff. The diff text, line numbers and counts always come from
   git. The agent only supplies the grouping, the explanations and the findings: unknown hunks are
   dropped, hunks it left out get a last group, and a finding keeps its line only if the diff
   shows that line.
4. The review is written to `.orca/review-loop/review.orcareview.json` in the workspace, which is
   added to `.git/info/exclude`. The review tab draws that file, and every button is a request to
   the worker.
5. **Fix with agent** launches the agent you chose in Settings through Orca, as a normal agent
   terminal with your usual permissions. The re-check starts once Orca has reported that agent
   done for 15 seconds (it reports done for an instant while an agent starts and between steps).
   If the worker restarts in that window, press **Review again**.

## Settings

Fixing agent (default `claude`), reviewer model, base branch, fix rounds, extra review
instructions.

## Limits

- The reviewer is Claude Code only. The fixing agent can be any agent Orca launches.
- Findings are an agent's reading of the diff: check them before you act. The fix prompt is built
  from those findings, so a fix only starts when you press the button (and continues only within
  the fix rounds you set).
- No posting to GitHub or GitLab, no review queue, no syntax highlighting, no move detection
  beyond git's rename detection.
- Workspaces on SSH hosts or paired servers are refused.

## Develop

No build step: Orca transpiles the TypeScript when it loads.

```sh
bun install && orca plugin types .
bun run typecheck && orca plugin test . && orca plugin check . && orca plugin validate .
orca plugin dev watch .
```

`orca plugin test .` runs the whole loop against a real git repository in a temp folder, with only
the reviewer agent faked.
