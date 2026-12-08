# CodeRabbit UX and features

CodeRabbit is the clearest category leader among independent AI code-review products. GitHub Marketplace/install-count aggregators put it at roughly 395k installs, far ahead of other independent review assistants, and an AIMultiple benchmark ranked it first among the tools measured here. Those are popularity signals, not correctness proof.

Primary sources: [pull-request review](https://docs.coderabbit.ai/overview/pull-request-review), [review overview](https://docs.coderabbit.ai/guides/code-review-overview), [walkthroughs](https://docs.coderabbit.ai/pr-reviews/walkthroughs), [triage](https://docs.coderabbit.ai/triage/index.md), [change stacks](https://docs.coderabbit.ai/change-stack/index.md).

## UX flow

The extracted flow is in [`coderabbit-flow.mmd`](./coderabbit-flow.mmd).

```mermaid
flowchart TD
  A[Install app] --> B[Configure repository] --> C[Open or update PR]
  C --> D[Webhook review] --> E[Walkthrough and inline findings]
  E --> F[Author acts or corrects the bot] --> G[Incremental re-review]
  G --> H[Human approval and merge]
```

## Feature inventory

- Automatic PR reviews after installation, with manual review commands when wanted.
- Pull-request walkthrough: summary, change breakdown and generated diagrams where useful.
- Inline findings with rationale and suggested changes; some can be committed directly.
- Incremental reviews of new commits rather than treating every push as a fresh PR.
- Repository-specific instructions, review profiles and path-level rules.
- Learnings from user replies/corrections, reusable in later reviews.
- PR chat: the author can ask CodeRabbit questions in review comments.
- Tool-aware context: linters/static analyzers and other signals can be folded into review output.
- Review status and controls in the PR, including triage-oriented handling for large queues.
- Stacked/dependent change support through change-stack workflows.
- SaaS/forge-centric operation across GitHub and GitLab; the PR is the primary object.

## UX shape

CodeRabbit is a **hosted PR reviewer**. Its center of gravity is after code has been pushed: the bot joins the PR, leaves structured feedback, learns from feedback, and re-reviews updates. Its strongest UX property is low-friction asynchronous collaboration in the place teams already review.
