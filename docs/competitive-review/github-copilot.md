# GitHub Copilot code review UX and features

Copilot code review is the distribution incumbent: it lives directly in GitHub's reviewer model and IDE ecosystem. It does not need a separate destination or mental model; teams request Copilot as a reviewer or configure automatic review in supported workflows.

Primary sources: [Copilot code review concepts](https://docs.github.com/en/copilot/concepts/agent-capabilities/agent-powered-workflows-and-operations/code-review), [using Copilot code review](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/use-code-review).

## UX flow

The extracted flow is in [`github-copilot-flow.mmd`](./github-copilot-flow.mmd).

```mermaid
flowchart TD
  A[Open PR] --> B[Copilot requested automatically or manually]
  B --> C[Analyze diff] --> D[Review comments and suggestions]
  D --> E[Author applies or dismisses] --> F[Push and re-review or merge]
```

## Feature inventory

- Native pull-request reviewer integration: Copilot appears as a reviewer in GitHub.
- Manual request by an author/reviewer, plus automatic review in configured workflows.
- Inline comments and concrete suggested changes that can be applied through the GitHub UI.
- Repository custom instructions that shape review behavior.
- Strong fit with the broader Copilot coding-agent ecosystem: review can lead into agentic repair workflows.
- GitHub-native permissions, notifications, review state and audit trail.
- Low setup cost for teams already using GitHub and Copilot.
- Primarily diff/PR-centric rather than a separately visible full-codebase reasoning product.

## UX shape

Copilot is the **default embedded reviewer**. Its strongest feature is presence: no extra surface, no extra review protocol, and one-click application inside GitHub. Its weakness is also its shape: the workflow is mostly post-push PR review inside GitHub rather than a persistent local pre-PR control loop.
