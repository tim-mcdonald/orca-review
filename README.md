# Review Loop

An [Orca](https://github.com/stablyai/orca) plugin that reviews a workspace's changes before they
become a PR, in the style of Devin Review: a read-only agent groups the diff in reading order,
explains each group and flags bugs. You send findings to an agent to fix, and they are re-checked
when it finishes.

It reviews the focused workspace's branch against its base branch, uncommitted and new files
included, so it works the same for GitHub and GitLab repositories and needs no PR.

When the workspace has a GitHub pull request or a GitLab merge request (read "pull request" below
as either), the review is also where you review that pull
request, as in Devin Review: it shows the pull request's state, takes your own comments on lines,
and sends a review (comment, approve or request changes) with the findings you tick. It works
with Orca's own pull request features and does not repeat them: the pull request is found through
Orca's link, linked in Orca when it was not, and checks, merging and the conversation stay in
Orca's Checks panel and pull request tab.

## What you get

- **Review tab** (a full-width editor tab): an overview of what the change does, the findings, and
  the diff as a guide (related hunks grouped across files, in reading order, each group explained)
  or by file. Findings also show under the line they are about.
- **Progress**: while a review, a fix or a re-check runs, the tab shows what is running and for
  how long, and the panel and status bar say the same.
- **Decision and evidence**: each review opens with merge risk and objective proof when a
  verification command is configured: passed or failed, exit code, duration and output. Reviewer
  suggested checks stay collapsed as advice, never as evidence.
- **Coverage accounting**: git and the plugin, not the model, count changed files and hunks, how
  many fit in the review prompt, large files that could not be reviewed, and hunks the reviewer
  failed to place. Gaps make the review say **Partial review** instead of pretending to be clear.
- **Findings** as bug, warning or info, sorted into Needs your attention, Agent is fixing, Notes,
  Fixed and Dismissed. A review is clear when no bug or warning is open: info findings are notes,
  shown in the tab but not counted.
- **Fix with agent**: launches an agent in the workspace on one finding or on every open bug and
  warning. When the agent finishes, the change is reviewed again and each finding is marked fixed
  or left open. Fix rounds (Settings) lets that repeat on its own, up to 5 rounds.
- **Ask agent**: on the change, a finding or a hunk. It starts an agent in the workspace with that
  context and your question, and focuses its terminal.
- **Pull request** (GitHub) or **merge request** (GitLab): the review tab shows its number, title, state, review decision and
  checks. The title opens it in the browser, the checks open Orca's Checks panel. The change is
  compared against the branch the pull request merges into.
- **Your own comments**: press a line number in the diff to comment on that line. A comment is a
  finding like the reviewer's: it can be fixed by the agent, dismissed, and sent with a review.
  A later review leaves it open unless an agent was sent to fix it.
- **Review pull request**: comment, approve or request changes, with a summary and the findings
  you tick. Findings go on their lines when the workspace is exactly what was pushed; otherwise
  they are listed in the review text with file and line. Nothing is sent before you press Send,
  and a finding is sent once.
- **Threads from the pull request**: unresolved review threads from other people show as findings
  marked with their author. Each can be sent to the agent from its card; "fix all" leaves them out.
  A thread resolved on GitHub or GitLab is marked fixed, and open again if it is reopened there.
- **Manual control**: a local review starts when you choose Review changes. The only automatic
  re-review is the narrower re-check after a fixing agent you started finishes.
- **New commits**: the tab says when the branch moved since the review and offers a new one.
- **Memory**: dismissing a finding teaches later reviews in every worktree of the repository not
  to raise the same finding again unless the failure is materially different.
- **Keys** in the review tab: `a` approve, `r` request changes, `c` comment, `n` read the pull
  request again.
- **Review panel** in the right sidebar, a status bar item for the focused workspace, and three
  palette commands: review this workspace's changes, open review, fix open findings.

## Requirements

Orca 1.4.259 or newer and `git`. The strictest reviewer backends need one supported reviewer CLI
installed and signed in: Claude Code (`claude`), Pi (`pi`), OpenCode v2 (`opencode`), Antigravity
CLI (`agy`), or Devin CLI (`devin`). You can instead use `terminal:<agent>` with any agent Orca
launches. The fixing and question-answering agent can be any agent Orca launches. The workspace
must be on this computer. The pull request features need the forge's CLI signed in, `gh` for GitHub or `glab`
for GitLab; without it the review works as before, on the branch alone.

## Load it

```sh
orca plugin dev load .     # prints the access it needs and the command to approve it
```

Then run **Review Loop: Review this workspace's changes** from the command palette, or press
**Review changes** in the Review panel.

## How it works

1. The worker runs `git diff` against the merge base with the base branch (the remote's default
   branch unless you set one) and adds untracked files. Lockfiles, binary files, credential-shaped
   files and files with more than 1,500 changed lines are listed but not shown. Credential-shaped
   contents are excluded before the diff is assembled and become explicit coverage gaps; filenames
   alone are still shown so the reviewer knows that input was withheld. Git attributes that
   suppress a diff (`-diff` or the `binary` macro, in any `.gitattributes`, even one committed
   before the change) cannot hide text: suppressed files are detected with `git check-attr` and
   their real text is recovered into the review. Only true binary content (NUL bytes) stays
   excluded, and external diff drivers and textconv commands are never executed.
2. It asks the reviewer backend you chose in Settings. The direct backends (`claude`, `pi`,
   `opencode`, `agy`/`antigravity`, `devin`) run headless with backend-specific output decoding
   and restrictions on mutation. Claude Code runs in its restricted mode and is limited to `Read`
   and `Glob` with no shell, MCP servers, hooks, project settings or saved session; the adapter
   probes for `--restricted` support once and refuses to run without it rather than silently
   weakening confinement. Pi is limited
   to `read`, `find` and `ls` with MCP, other extensions, skills, prompt templates, context
   files and session persistence disabled; a plugin-owned extension checks each read/search path
   against the workspace and credential-shaped files, and blocks credential material in read
   output. OpenCode, Antigravity and Devin all run in a temporary
   filtered view of the workspace outside the repository, without root agent configuration, so
   project hooks and MCP servers are not discovered and credential files and symlinks are absent —
   a symlink in the repository cannot become a read path outside the workspace for any of them.
   OpenCode additionally runs standalone with project configuration disabled and a plugin-owned
   inline reviewer agent that denies every action except local read, glob and list
   (grep is denied because OpenCode cannot confine its search path) plus explicit denies for
   credential-shaped files and outside directories, as a second layer inside the mirror.
   Antigravity uses stream-json input with session-scoped permissions that deny writes, commands,
   URL execution/reads/downloads, MCP and unsandboxed execution; because Antigravity's permission
   engine has no action for its network, browser, workflow, image or subagent tools at all, a
   plugin-owned workspace hook gates every tool call against a read-only allowlist and denies the
   rest. Devin uses a plugin-owned permission file that denies execution, edits, writes,
   fetches, web search, MCP tools and subagents, disables cloud configuration import and
   nonessential tools, and applies the same read-only-allowlist hook, because several of Devin's
   meta tools (`skill`, the MCP meta-tools) ignore its `disabled_tools` list. The hook gates need
   a POSIX shell, so the Antigravity and Devin reviewers refuse to run on Windows; use Pi,
   OpenCode or Claude there.

   `terminal:<agent>` supports any agent Orca launches. The worker writes the full review prompt
   to `.orca/review-loop/reviewer-prompt.md`, starts that agent through Orca with a short
   instruction prompt, waits for Orca to report it done, and reads the machine-readable answer
   from `.orca/review-loop/reviewer-reply.json`. This mode is universal but weaker: Orca's generic
   launch API has no read-only parameter, so the agent runs with normal terminal permissions.
   Newer Orcas can carry the configured model and effort into that launch; older Orcas use the
   agent's default. Use terminal mode only when you accept that trust level. It is refused for a
   pull or merge request someone else opened, since that code could steer an unsandboxed agent.

   The prompt, diff validation, findings, fixing and re-check loop are the same for every backend.
   The first review and every **Review again** are full reviews: the reviewer is asked to read
   the changed files and their callers and to report every problem it can show with a failing
   input.
3. The reply is checked against the diff. The diff text, line numbers and counts always come from
   git. The agent only supplies the grouping, the explanations and the findings: unknown hunks are
   dropped, hunks it left out get a last group, and a finding keeps its line only if the diff
   shows that line.
4. The review is written atomically to `.orca/review-loop/review.orcareview.json` in the
   workspace, which is added to `.git/info/exclude`. Because the file is workspace-visible, it is
   signed with an HMAC key in plugin storage; the worker and the review tab both verify that tag
   before trusting the file. The review tab draws that verified file, and every button is a
   request to the worker.
5. The review that runs after a fix is a re-check. The reviewer is told which lines changed
   since the last review and reads the whole function or block around each of them, since a fix
   can uncover a second problem in the same place. It may raise something new elsewhere only
   with a concrete failing input. **Review again** always reads the whole change. In every later
   review, fixed and dismissed findings are sent as closed. A new finding with the file and title
   of an existing one adds no second card, and a bug or warning that repeats a fixed finding
   reopens it.
6. Repository instructions can live in `.reviewloop.md`. They are read from the base branch, not
   from the branch under review, so the change cannot rewrite its own review rules. Dismissed
   findings are kept in plugin storage under a hash of the repository's common git directory and
   are shown to later reviews as rejection feedback. When `verifyCommand` is set, that command
   runs in the workspace beside the review and its result is stored with the round it belongs to.
   A failed result is passed to the fixing agent as evidence to reproduce and fix.
7. **Fix with agent** launches the agent you chose in Settings through Orca, as a normal agent
   terminal with your usual permissions. It is asked to fix the cause of each finding, not only
   the reported input. The re-check starts once Orca has reported that agent done for 15 seconds
   (it reports done for an instant while an agent starts and between steps).

8. The pull request is read with `gh pr view` or `glab mr view` (by Orca's link for the workspace,
   else by the branch) when a review starts, when the review tab opens, on Refresh and before a
   review is sent. A review is sent as the signed-in user, pinned to the reviewed commit. The
   reviewer's words come from code it read, so they are sent with `@` mentions and GitLab quick
   actions (a line that starts with `/`) disarmed.
9. GitHub takes a review as one request. GitLab has no such thing, so it goes in parts: the
   approval or the request for changes first (if GitLab refuses it, nothing is sent), then each
   ticked finding as its own thread, then your summary as a comment. A finding GitLab refuses on
   its line goes into that comment with its file and line.

## Trust boundaries and residual risks

Review Loop reduces the blast radius of a malicious or broken review input; it does not make the
model or the workspace trustworthy. The important boundaries are these:

- **Reviewer backends are vendor permission systems, not a plugin sandbox.** The Claude, Pi,
  OpenCode and Antigravity adapters are intended both to prevent mutation and to confine reads to
  the review input, with credential-shaped files excluded from the diff, absent from mirrors, or
  denied. Claude confinement uses `--restricted` plus `blockReadsOutsideWorkingDirectories`, and
  the reviewer refuses to run on a Claude Code without `--restricted` (introduced in v2.1.248);
  prefer a current version, because upstream boundary fixes for restricted mode continued after
  that release. Fake-secret probes of the Pi, OpenCode and Antigravity adapters
  have shown credential files blocked or absent and an arbitrary file outside the workspace denied,
  but those guarantees ultimately depend on the installed CLI and version.
- **The Antigravity and Devin read-only gates are shell hooks, and hooks fail open if they cannot
  run.** Their allowlist hook is a small POSIX shell script both CLIs execute before each tool
  call; if the shell or script cannot execute, both CLIs carry on as if it had allowed the call.
  That is why these two reviewers refuse Windows rather than degrading silently. On POSIX, keep
  them as defense in depth, not as proof: the permission rules beneath them still apply.
- **Devin CLI is the exception for read confinement.** Its adapter denies execution, writes,
  fetches, web search, MCP and subagents, runs in the filtered mirror, blocks its skill and MCP
  meta-tools with the hook, disables Devin Cloud configuration import and denies common credential
  paths (including Devin's own `~/.local/share/devin`). Local Devin plugins' rules and hooks can
  still load in the session — there is no switch that isolates them — and current Devin CLI
  versions still auto-approve read-only tools outside the workspace with no workspace-only read
  boundary the plugin can enforce. A prompt-injected
  Devin reviewer can therefore read arbitrary non-credential files outside the workspace. Choose
  another reviewer backend when reviewing code you do not trust with those files.
- **`terminal:<agent>` is not enforced read-only.** It is a compatibility backend: the agent runs
  as a normal Orca terminal with your usual permissions, and only the prompt asks it not to
  modify files.
- **Prompt-injection resistance is best-effort.** Diff sections, previous findings, dismissal
  memory, verification output and findings sent to a fixing agent are wrapped behind per-prompt
  random boundaries and labelled as data. That makes static delimiter injection much harder, but
  a model can still follow malicious text. Do not treat the fencing as a hard security boundary.
- **Fixing and question-answering agents run with your normal permissions.** They are launched as
  ordinary Orca agent terminals. The verification command also runs in the workspace with your
  permissions (through the shell), and even a command such as `npm test` can execute code from
  the repository. Configure it only for repositories whose test/build entry points you already
  trust. Process timeouts kill the command's process group, but they are not isolation.
- **The HMAC tag is tamper evidence for workspace-file state, not defence against a fully
  malicious agent.** It stops a repository or another writer of the workspace file from replacing
  review state without the plugin-storage key. An agent already running with your user permissions
  may be able to read plugin storage or otherwise act as you; that is outside the HMAC boundary.
- **`.reviewloop.md` is trusted instructions.** Reading it from the base branch prevents the pull
  request branch from changing it, but the base branch of an untrusted repository is still
  attacker-controlled. Do not put instructions there that you would not give the reviewer.
- **Nothing is posted or fixed automatically without a person starting it.** Pull-request review
  text is shown in the submit form before sending, reviewer-controlled mentions and GitLab quick
  actions are disarmed, and pull-request threads are sent to a fixing agent only when you choose
  Fix on that thread.

## Settings

Reviewer backend (`claude`, `pi`, `opencode`, `agy`/`antigravity`, `devin`, or
`terminal:<any Orca agent>`; default `claude`), reviewer model in the direct CLI's own model
syntax, reviewer effort, fixing/ask agent (default `claude`), fixing model and effort where the
launch supports them (empty inherits the reviewer model only when reviewer and fixing agent are
the same), base branch, fix rounds, extra review instructions, and verification command. The verification command runs exactly as typed in every
reviewed workspace, so set it to a command you already trust for the repositories you review.

The Review panel has a collapsed **Agent preferences** picker when it can inventory installed
agents. Newer Orcas expose models and reasoning efforts through the plugin host API too. On older
Orcas the panel can still use `orca agent installed --json` to offer the installed agent choices,
but model and effort stay in the text settings because those hosts cannot carry them through
`agent.launch`.

## Agent compatibility

| Reviewer setting | Runs | Read-only enforced | Reads outside workspace |
| --- | --- | --- | --- |
| `claude`, `pi`, `opencode` | headless CLI adapter | yes | blocked |
| `agy` / `antigravity` | headless CLI adapter, POSIX only | yes | blocked |
| `devin` | headless CLI adapter, POSIX only | yes (no writes or execution) | **allowed**, see below |
| `terminal:<agent>` | any agent in Orca's launch catalog, in a normal terminal | no, prompt only | not restricted |

`terminal:<agent>` ids are matched case-insensitively against Orca's agent catalog, so ids with `-`
or `.` work. Older Orcas without the catalog launch the id as typed; they apply the agent's default
model and effort. The settings accept ids up to 80 characters. The plugin uses only Node APIs with
fallbacks (for example `O_NOFOLLOW` is skipped on Windows), so it runs on macOS, Linux and Windows;
the Antigravity and Devin reviewers are the exception above because their read-only gate is a
POSIX shell hook.

**Devin residual risk.** The Devin adapter cannot confine reads to the workspace, so a prompt-injected
review can read non-credential files elsewhere on the computer. The Review panel warns when Devin
(directly or as `terminal:devin`) is the reviewer. Credential-shaped files (keys, `.env`, cloud and
token files, `credentials.toml`, `auth.json`) are excluded from the diff, absent from the mirrors
Devin reads and denied outside them where the adapter can name the path, but that does not
cover arbitrary files outside the workspace.

**Capability note.** `terminal:send` stays in the manifest: Orca's `terminal.close`, which Cancel fix
and closing a finished or timed-out terminal reviewer use, needs it.

## Limits

- Direct headless reviewers are limited to Claude Code, Pi, OpenCode, Antigravity CLI and Devin
  CLI. `terminal:<agent>` broadens reviewing to any Orca agent, but it is a compatibility backend,
  not a security boundary: nothing enforces the prompt's read-only instruction, agents may stop
  for permission, and completion depends on Orca's agent-status integration for that CLI. Prefer
  a direct backend when one exists, and prefer a workspace-confined direct backend over Devin for
  untrusted code. Backend adapters are small and capability-based: adding one means adding
  invocation, mutation enforcement, read confinement where the CLI supports it and output
  decoding, not changing review logic.
- Findings are an agent's reading of the diff: check them before you act. The fix prompt is built
  from those findings, so a fix only starts when you press the button (and continues only within
  the fix rounds you set).
- Pull request features cover GitHub and GitLab. On GitLab the checks are the head pipeline as
  one check, and Request changes needs a GitLab tier that has it. Other forges are reviewed as a
  branch: nothing is read from them or sent to them.
- Threads from the pull request are other people's text. They go to an agent only when you press
  Fix on that thread's card, never with "fix all" or a later fix round.
- No review queue, no merge button (Orca's pull request tab has one), no resolving threads, no
  syntax highlighting, no move detection beyond git's rename detection.
- The verification command is only objective evidence for the command you configured; it is not a
  proof that the whole change is correct.
- Workspaces on SSH hosts or paired servers are refused.
- The exact read-only and read-confinement guarantees are the guarantees of the selected CLI's
  permission system. Keep reviewer CLIs current: older versions may lack the headless,
  inline-configuration or permission flags an adapter uses (OpenCode support is v2-style), and
  should fail rather than silently run with more access. Devin CLI's current limitation is called
  out above because it is a limitation of the CLI rather than merely of this adapter.

## Measuring the loop

The aim is that one to three reviews with fixes end in a clean review, without hiding real
problems to get there. Prompt changes are judged against a small benchmark, not by feel. The
harness and its fixtures are not in this repository: the fixtures are code with deliberate bugs,
which the plugin would flag whenever it reviews this repository itself.

**Method**

- **Fixtures**: two small projects, each a base commit plus a change with four seeded bugs: a
  JavaScript shopping cart and a Python scheduling helper. Each has a manifest of its bugs, a
  checker script for the correct behaviour, and a second list of real but less obvious problems
  in the same code.
- **One run is the real loop**: review, a headless fixer on every open bug and warning, re-check,
  up to three reviews. It calls the plugin's own prompt and reply-checking code (`src/guide.ts`),
  so a prompt change is exactly what gets measured.
- **Pinned model**: the measured reviewer and fixer ran on Claude Sonnet at medium effort; the benchmark harness is model-specific even though the plugin is not.
- **Mechanical scoring**: a finding is matched to a seeded bug by file, place and key words. A
  finding raised after the first review is classed as a missed seeded bug, a problem with the
  fixer's own change, a repeat of an earlier finding, or a remark on unchanged code. Scoring
  spends no model calls, so it can be rerun and tuned freely.

**Results so far**

"Before" is the first version of the prompts. "Latest" is the most recent measured run. A run is
clean when no bug or warning is open.

| | cart before | cart latest | sched before | sched latest |
|---|---|---|---|---|
| First review finds all 4 seeded bugs | 10/10 | 8/8 | 5/5 | 4/4 |
| Clean after the first re-check | 6/10 | 8/8 | 1/5 | 2/4 |
| Clean within 3 reviews | 9/10 | 8/8 | 5/5 | 3/4 |
| Re-checks that raise a new bug or warning | 5/14 | 0/8 | 4/9 | 3/6 |
| Checker passes on the final code | 10/10 | 8/8 | 5/5 | 4/4 |

A review of these fixtures takes about 10 seconds and 6 cents.

**What the numbers changed**

- **Notes do not block a clean review.** 14 of the 23 findings raised after the first review were
  info. They are now shown as notes and not counted.
- **Closed findings stay closed.** Fixed and dismissed findings are sent to the reviewer as
  closed, and an exact repeat adds no second card.
- **The re-check looks at what the fix touched**, not at the whole change again.
- **The fixer is asked to fix the cause.** Every cart run that was not clean after the first
  re-check came from one incomplete fix. With the new fix prompt that happened in 0 of 8 runs.
- **Tried and dropped**: a second pass of the first review, to find problems hidden behind the
  first findings. It gave 2 useful findings in 12 runs, 4 unwanted cards and twice the cost.

**What the numbers do not show**

- The runs are few (4 to 10 per fixture) and both fixtures have shaped the prompts, so treat the
  table as a best case.
- The fixtures are small. The first review finds every seeded bug every time, so this says little
  about what a review misses on a real change.
- Less obvious problems in the same function as a seeded bug still tend to surface on a re-check
  or not at all. The re-check now reads the whole function around a fix for that reason; that
  change was made after the latest run and is not measured yet.
- The headless fixer (file tools only, no shell) is not the same as an agent session in Orca.


## Credits

Icons are from [Lucide](https://lucide.dev) (ISC License).

## Develop

No build step: Orca transpiles the TypeScript when it loads.

```sh
bun install && orca plugin types .
bun run typecheck && orca plugin test . && orca plugin check . && orca plugin validate .
orca plugin dev watch .
```

`orca plugin test .` runs the whole loop against a real git repository in a temp folder, with only
the reviewer agent faked.

Note: with `node_modules` installed, `orca plugin inspect .` refuses the folder because
`node_modules/.bin` contains symlinks and inspect hashes the working tree the way install does.
The release path is unaffected — `orca plugin release-entry .` reads the committed HEAD, which
never contains `node_modules` — and `dev load`/`dev watch`/`validate`/`check`/`test` all work in
the dirty checkout. Run `inspect` in a clean clone if you need it.
