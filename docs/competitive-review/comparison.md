# Competitive comparison and differentiation

## Why these three

- **CodeRabbit**: strongest independent install signal (roughly 395k GitHub Marketplace installs in public aggregators) and the strongest benchmark result among the compared tools in the cited AIMultiple benchmark.
- **Greptile**: clearest full-codebase-context positioning and a directly competing AI PR-review workflow.
- **GitHub Copilot code review**: largest distribution surface because it is embedded in GitHub and the Copilot product family.

## Feature comparison

| Capability | CodeRabbit | Greptile | Copilot review | Orca Review Loop |
|---|---|---|---|---|
| Primary object | Hosted PR | Indexed repo + hosted PR | Hosted PR | Live local workspace |
| First feedback point | After push/PR | After push/PR | After push/PR | Before commit or PR; also on save |
| Automatic incremental review | Yes | Yes | Workflow-dependent | Yes, save-triggered and diff-aware |
| Full-codebase context | Partial/tool-dependent | Core differentiator | Mostly PR/GitHub context | Local semantic retrieval remains a gap |
| Diff/line grounding | Strong | Strong | Strong | Mechanically enforced against git diff |
| One-click fixes | Suggestions in PR | Suggestions in PR | Native apply suggestions | Workspace agent edits real files |
| Closed-loop fix verification | Limited to later review/CI | Limited to later review/CI | GitHub checks/CI | Agent fix + narrowed re-check + local command evidence |
| Memory/learning | Yes | Yes | Instructions; product-dependent | Persistent rejection memory across worktrees |
| Risk/effort triage | Review metadata/triage features | Confidence/tier orientation | Basic review comments | Explicit merge risk + human review effort |
| Team analytics/admin | Strong SaaS surface | Strong SaaS surface | GitHub-native surface | Not built |
| Human control model | Bot comments in PR | Bot comments in PR | Reviewer in GitHub | Nothing posts until the human sends it |
| Platform neutrality | GitHub/GitLab | GitHub-centric with other surfaces | GitHub-first | Any local git repo; PR integration for GitHub/GitLab |

## What makes them different

The competitors are optimized for a **team asynchronous review loop**. Their product surface is the pull request: webhook in, comments out, feedback learned, repeat on push. This makes them strong at team scale, administration, analytics and one-click collaboration.

Orca Review Loop is optimized for a **personal synchronous authoring loop**. The product surface is the working tree: review before pushing, repair in place, re-check locally, and only then decide what the team should see. This is a different category boundary, not merely a missing feature.

## Gaps closed in this pass

| Competitor strength | Implemented Orca response |
|---|---|
| Automatic incremental review | `reviewOnSave` watches explicit editor saves, debounces them and reviews only when the reviewed patch/base actually changed |
| Risk/triage metadata | Reviewer now returns merge risk and a 1–5 human review-effort score rendered near the top of the review |
| Memory/learning | Dismissed findings persist per repository across worktrees and are fed back as negative examples |
| Actionable verification | User-configured verification commands run in the workspace; reviewer-suggested proof can be explicitly trusted per repository, then status, exit code, duration and output are persisted and rendered |
| Repo-specific guidance | `.reviewloop.md` is read from the base branch, making review policy versioned but resistant to branch self-modification |
| Proof-oriented review | Reviewer returns a proof plan; the fixing agent must report the narrowest test/typecheck/reproduction evidence it ran |

## What still sets Orca apart

1. **Zero-push feedback.** The fastest review is the one that happens before the PR exists. Hosted bots cannot review uncommitted truth without becoming a local agent.
2. **Closed-loop repair in the real workspace.** Competitors can suggest patches; Orca can hand exact findings to a full workspace agent, wait for completion, and re-check the result.
3. **Objective evidence beside model judgment.** A trusted local command produces durable proof artifacts. This is stronger epistemically than another model saying “confidence: high”. Human approval is still required before a reviewer-suggested command becomes durable automation.
4. **Diff-grounded output validation.** Git owns files, hunks and line numbers; the model can only organize and explain them. This prevents a common class of hallucinated inline review comments.
5. **Human-gated publication.** PR approval/request-changes remains an explicit human decision, while local mechanical work is automated.
6. **Policy security.** Review instructions are read from the base branch, preventing the change under review from weakening its own reviewer.

## 100x improvement thesis

The multiplier is not a bigger model prompt. It is loop compression and error prevention:

- **Time to first signal:** push/webhook latency is removed; saving a file can start review locally.
- **Time to corrected code:** comment → copy patch → apply → push becomes click → agent fixes → automatic narrowed re-check.
- **Repeated-noise cost:** dismissal memory compounds across branches instead of resetting every PR.
- **False-confidence cost:** verification output and merge-risk/effort framing make uncertainty visible instead of hiding it behind a confident summary.
- **Review-policy drift:** base-branch instructions make custom review behavior versioned and auditable.

This thesis is not yet proven as a numeric 100x. The next measurement should compare end-to-end time from “edit complete” to “clean verified review” and repeated-finding rate against the pre-change benchmark.

## Remaining competitor gaps worth considering later

- Full-codebase semantic index/graph retrieval comparable to Greptile.
- Team dashboards, analytics, triage queues and organization administration comparable to CodeRabbit/Greptile.
- Managed cloud operation and mobile notifications.
- Deeper IDE-native inline decorations while editing, rather than primarily a review editor.
- Policy-controlled auto-fix confidence tiers: e.g. automatic only for formatting, human approval for behavioral changes.

These are deliberately not all implemented now. Chasing SaaS administration would dilute the local control-plane advantage; the highest-leverage next product investment is codebase graph context plus measured noise reduction.
