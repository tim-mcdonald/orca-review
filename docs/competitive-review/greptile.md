# Greptile UX and features

Greptile's central promise is full-codebase context: it indexes the repository and uses the graph of callers, dependencies and related code to review a diff. Its public positioning is more codebase-aware than a conventional diff-only reviewer.

Primary sources: [key features](https://www.greptile.com/docs/code-review/key-features), [first PR review](https://www.greptile.com/docs/code-review/first-pr-review), [review tiers](https://www.greptile.com/docs/code-review/review-tiers).

## UX flow

The extracted flow is in [`greptile-flow.mmd`](./greptile-flow.mmd).

```mermaid
flowchart TD
  A[Index codebase graph] --> B[PR opened] --> C[Choose tier]
  C --> D[Retrieve graph context and memory] --> E[Summary and inline comments]
  E --> F[Author applies or teaches] --> G[Incremental re-review] --> H[Merge]
```

## Feature inventory

- Full-codebase indexing and graph-aware context retrieval.
- Inline PR comments grounded in related files, callers and dependencies.
- PR summaries that explain the change in system context.
- Review tiers that trade speed for depth, letting teams choose the cost/latency/rigor balance.
- Configurable repository instructions and review behavior.
- Learning from reviewer feedback; corrections become future review context.
- Suggested patches or concrete code changes in comments.
- Automatic/incremental review as PRs evolve.
- MCP/API ecosystem around codebase context, useful beyond the review bot itself.
- SaaS/forge-centric operation; the PR and repository index are the primary objects.

## UX shape

Greptile is a **context engine attached to PR review**. Its differentiation is recall: find distant consequences a diff-only model misses. The tradeoff is that feedback still arrives after a push, inside hosted PR infrastructure, and depends on an indexing pipeline outside the developer's working tree.
