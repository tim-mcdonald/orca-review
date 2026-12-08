# Orca Review Loop UX and features

Orca Review Loop is a local-first Orca plugin. It reviews the actual workspace before a PR exists, keeps git as the source of truth, and closes the loop with a workspace agent that can fix findings and be re-checked.

## UX flow

The extracted flow is in [`orca-review-flow.mmd`](./orca-review-flow.mmd).

```mermaid
flowchart TD
  A[Edit in workspace] --> B[Save or press Review]
  B --> C[Diff and context collection]
  C --> D[Read-only reviewer plus objective verification]
  D --> E[Validated review editor]
  E --> F[Human triages]
  F --> G[Workspace agent fixes]
  G --> H[Narrowed re-check]
  H --> I[PR review decision]
```

## Feature inventory

### Core review

- Reviews committed, staged, unstaged and untracked changes against the merge base before a PR exists.
- Uses a read-only Claude Code process restricted to `Read`, `Grep` and `Glob`; no shell, hooks, MCP or persistent session.
- Treats git as the authority for files, hunks and lines. The model supplies grouping, explanations and findings; invalid model output is dropped or normalized.
- Groups related hunks across files in dependency-aware reading order and explains each group.
- Full-width custom editor with overview, findings, guide/file diff views, progress and line-level comments.
- Sidebar panel and status-bar summary for the focused workspace.

### Decision support added in this improvement pass

- Merge-risk assessment (`low`, `medium`, `high`, `critical`) with a concrete explanation.
- Review-effort score from 1 to 5, telling the human how carefully to read instead of pretending the bot replaces judgment.
- A proof plan: concrete commands and manual checks the reviewer recommends.
- Objective verification evidence from a user-configured or explicitly trusted repository command, with status, exit code, duration and output. Reviewer-suggested commands are visible before the human trusts them; trusting one stores it only for that repository, with an in-review way to forget it again.
- Base-branch `.reviewloop.md` instructions, so a reviewed branch cannot rewrite its own review policy.
- Persistent dismissal memory scoped to the repository across worktrees, fed back as negative examples to later reviews.
- Optional automatic re-review after explicit editor saves when the reviewed diff actually changed.

### Agentic repair loop

- One-click fix for one finding or all open bugs/warnings using any agent Orca can launch.
- The fixing agent receives exact file/line/failure evidence and is instructed to fix root causes and verify with the narrowest repository command.
- Automatic re-check after the agent settles, narrowed to lines changed since the last review.
- Configurable bounded autonomous fix rounds, so the loop can converge without uncontrolled looping.
- Findings move through open, fixing, fixed and dismissed states; exact repeats do not duplicate cards and fixed regressions can reopen.

### Pull-request integration

- Works with GitHub and GitLab through `gh`/`glab` when a PR/MR exists, while branch review works without one.
- Reads PR metadata, checks, review decision and unresolved external threads.
- External threads become clearly attributed findings and can be individually sent to an agent.
- Supports comment, approve and request-changes review submission.
- Inline comments are posted only when the local workspace exactly matches the pushed head; otherwise they are safely flattened into the review body with file/line references.
- Sanitizes reviewer text for `@` mentions and GitLab quick actions before posting.

## UX shape

Orca Review Loop is a **local pre-PR review control plane**. Unlike the hosted competitors, the primary object is the live working tree. The developer does not have to push to learn whether the change is wrong, does not have to leave the editor to repair it, and gets objective local evidence alongside model judgment.
