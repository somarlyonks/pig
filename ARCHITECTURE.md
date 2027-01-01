# PiG — Architecture and Product Specification

PiG (Pi-durable In GitHub) is a GitHub App that runs durable AI coding jobs with [Pi](https://pi.dev). It is built on [`@earendil-works/pi-durable`](https://github.com/earendil-works/pi/tree/main/packages/durable): every job, agent conversation, model turn, tool call, and app checkpoint is committed to storage before it is shown or acted on. GitHub is the entire user interface: install the app, mention it in a comment, and it opens pull requests or reviews code.

This document specifies observable behavior. Implementation choices live in the code; product rules that must not drift live here.

## 1. Actors and trust boundaries

- **Installer / operator** owns the GitHub App, server, model credentials, and durable database. They install PiG on selected repositories.
- **Repository writers** (`admin`, `maintain`, `write`, or `push` permission) may use PiG in that repository. A repository may also allow extra GitHub logins through `.pig.yml`.
- **Repository readers and strangers** cannot start jobs. PiG verifies permission server-side before running anything, even when the comment came from a seemingly trusted association.
- **GitHub** is the source of truth for repository content, pull requests, reviews, tags, and releases.
- **Pi** is the reasoning engine. It runs as durable conversations inside the PiG process. Agent tools are selected per job and receive a restricted environment and filesystem view appropriate to their kind.

A public repository with the app installed may receive mention comments from anyone. Such comments become durable admission records and tasks, are authorized, denied, and answered cheaply, and never reach an agent conversation unless the author has write access (or is explicitly allowed by `.pig.yml`).

## 2. Invocation surface

Users interact by commenting on an issue or pull request:

| Command | Effect |
| --- | --- |
| `@pig <anything>` | Natural language: the job resolves it into work, review, cancel, help, or a plain reply |
| `@pig fix <instructions>` | Same as above, explicit work request |
| `@pig review [focus]` | Review the current pull request, optionally focusing on a topic |
| `@pig cancel` | Cancel queued/waiting/sleeping/running jobs for the current issue or pull request |
| `@pig help` | Show usage |

An explicit keyword (`fix`, `review`, `cancel`, `stop`, `help`) is resolved at planning time and costs no model call. Any other text becomes an `intent` job: admission is committed first without joining the per-repository serial chain, then the job verifies authorization and resolves the text into work, review, cancel, help, or a reply — using the dedicated decision model (`PIG_DECISION_MODEL`, such as `gateway/subq/subq-snap-1.3` over `<gateway>/systemone`) when configured, or the repository's chat model otherwise — and records that resolution in its checkpoint so a retry reuses it. Control intents (`cancel`, `help`, `reply`) finish immediately without waiting behind active coding jobs (when a decision model resolves `reply`, the chat model writes a short answer if configured); coding intents (`work`, `review`) atomically attach to the repository's serial chain before starting work. This keeps the command key stable, makes the decision auditable, lets natural-language cancellation interrupt running work, and means a question or a compliment never turns into a pull request. A host that cannot run a model resolves nothing: it answers with a notice.

An instance may also claim the repositories it serves (`PIG_REPOS`). A delivery for any other repository is ignored before admission, so two PiG instances cannot both work the same repository by accident. An unparseable entry stops the instance instead of being dropped. Without a claim the instance serves every repository its App installation can reach, which is also what it hands the runner, so admission and execution always agree on the same set.

When an operator configures an allowlist, PiG acts only for those GitHub logins and ignores every other actor before admission, including automatic reviews of pull requests they opened. With no allowlist, any author the repository authorizes may use PiG.

`/pig` is accepted as an alias for `@pig`, and the bot-style form `@pig[bot]` is accepted too. GitHub does not link any of these: the app's account is `pig[bot]` and its markdown mention token rejects both the bare slug and the brackets. PiG matches the text itself, so the missing link never affects delivery. Commands are case-insensitive. A bare `@pig` shows help.

Automatic behavior:

- **Automatic review** is queued when a pull request is `opened`, `reopened`, `synchronize`d, or marked `ready_for_review`.
- Draft pull requests are skipped when `review.skip_drafts` is true.
- Pull requests authored by PiG itself are never auto-reviewed, preventing feedback loops.
- A review event is deduplicated by repository, pull request number, and head SHA. `ready_for_review` has its own key so a draft PR can still be reviewed when it becomes ready at the same SHA.
- A stale automatic review (head SHA changed before it ran) is skipped because a newer event supersedes it.

PiG never edits a pull request body to add reviews, and never approves by default.

### 2.1 Command origin and reply channel

Every command records an **origin**: `github` or `console`.

- `github` is a mention in an issue or pull request comment. Replies and progress go to that issue or pull request.
- `console` is an operator console submitting a command through the authenticated dispatch API (§8). The console is a client only: PiG behaves the same whether or not a console exists, and no job depends on one.

A console command carries a **dispatch key**, stable across console retries, and a **claimed actor**, the GitHub login it acts for.

The reply channel follows the origin, not the job kind:

- Console commands whose artifacts live on GitHub (`work`, `review`) report progress on GitHub exactly like GitHub-originated commands.
- Console commands whose entire result is informational (`help`, `cancel`) are answered in the console. PiG posts no GitHub comment for them and records the answer on the job record, so the reply survives a console restart.

PiG verifies the claimed actor's repository permission with the GitHub API before running, and applies `.pig.yml` `permissions.allow` on top. The console holds **no GitHub credential**: the console's token authorizes "may submit commands to this PiG", and every GitHub read, write, and permission decision is PiG's own, made with its installation token.

## 3. Durable job contract

PiG uses one `pi-durable` Harness over one SQLite storage per host session. On the Node host, one process owns the database. On Cloudflare, one Durable Object owns one repository database. `pi-durable` has no cross-process locking. The Harness is resumed on startup or Durable Object start, which recovers tasks that were cut off by a crash, shutdown, hibernation, or host failure.

### Anchoring

Every `work` and `review` job is anchored to a real GitHub issue or pull request, whatever its origin. The anchor is what the job operates on and where it reports. PiG may create it, but never invents one that does not exist on GitHub.

- `work` and `review` require an issue or an open pull request.
- `control` is repository-scoped and takes no anchor.
- A console command may ask PiG to create the anchor (`anchor: auto`). PiG then creates one issue before preparing the workspace, and the job records the anchor number as a checkpoint before doing any work. This is the only way PiG creates an issue on its own.
- Anchor creation is idempotent through a hidden marker carrying the job's idempotency key: an attempt, retry, or resumed job reuses an existing anchor instead of opening a second one, and a missing marker search never falls back to creating a duplicate.
- A PiG-created anchor is a report location, not a command. It names the requesting login and its origin, and PiG adds no command text to it. Opening the issue plans no command, so PiG ignores it without writing durable state.
- The anchor unifies where a job reports, not what several commands mean. Two commands on one anchor are two jobs with two write targets, in admission order.

### Admission

Every webhook is verified from its raw body with `X-Hub-Signature-256`, parsed, and then admitted in one durable commit before GitHub receives its acknowledgement:

- A **delivery record** keyed by the GitHub delivery ID makes replays duplicates.
- A **command record** keyed by the stable command key makes repeated commands idempotent. A duplicate command reuses the original job task.
- A **repository record** tracks the tail of the per-repository job chain.
- A **job task** and its **job document** are created atomically with those records.

Ignored events (no mention, bot comments, PiG's own pull requests, bot pull requests not explicitly listed in `PIG_ALLOWED_ACTORS`, unsupported action, disallowed actor, unserved repository) return `202` without writing a delivery record so replays remain idempotent without growing storage. External bot pull requests trigger automatic reviews only when that bot login is explicitly named in `PIG_ALLOWED_ACTORS`; bot comments are always ignored.

### Task, conversation, and state

- Each command is a durable `pig.job` task with an input, phase checkpoint, attempt budget, and terminal outcome.
- A work or review job creates one **agent conversation per attempt**, owned by the job task. The conversation stores its model, thinking level, working directory, tool selection, instructions, transcript, and live task state.
- One **job document** per task stores status, the handler checkpoint, progress-comment ID, agent conversation ID, attempt number, summary, error, and a bounded event log. It survives the task's terminal state.
- Task-scoped documents are not used for job history because `pi-durable` retires them when the task ends.

### Ordering and concurrency

- Coding jobs are scheduled on per-repository **lanes** with optional bounded **concurrency pools** (`src/durable/schedule.ts`):
  - **`work` jobs** run on one per-repository serial `work` lane in admission order (structured on the same lane + pool mechanism so per-anchor `work` concurrency can be enabled later without changing durable state or handler contracts). A `work` job anchored to a pull request also attaches to that pull request's `review:pr:<number>` lane, so `work` and `review` targeting the **same** PR stay serialized in admission order while reviews on other PRs remain unaffected.
  - **`review` jobs** serialize per pull request (`review:pr:<number>`) so reviews on the same PR execute in admission order without racing, while reviews on **different pull requests run concurrently** up to `PIG_MAX_CONCURRENT_REVIEWS` (default `5`). Excess reviews enqueue into a persisted per-pool FIFO waiter queue (`RepoDoc.poolWaiters`) and sleep on a per-wait `PoolSlotSignal` (with a staggered crash-recovery backstop deadline) while still appearing as `waiting` in job read models. Reviews on other PRs do not block the `work` lane and `work` on issues or other PRs does not block them.
  - A terminal, failed, or cancelled predecessor unblocks its lane successor, releases its concurrency slot, and atomically transfers the freed slot in FIFO order to the next live, non-aborting waiter via `PoolSlotSignal` in the same commit.
- Control jobs (`help`, `cancel`, and notices) bypass all lanes and concurrency pools so cancellation stays responsive. An `intent` job also starts unchained so authorization and intent classification run immediately (allowing natural-language cancellation and replies without waiting behind long coding jobs); if it resolves to `work` or `review`, it atomically joins its target lane (and concurrency pool) before starting coding work. They still require authorization.
- Different repositories may run concurrently. On the remote runner, `PIG_RUNNER_MAX_BRIEFS` (default `5`) caps total simultaneous briefs/microVMs across all repositories served by that runner process.

### Retries and recovery

- A retryable failure ends the job phase `sleeping` with exponential backoff (15s, 30s, 60s, capped at 120s) and an incremented attempt. The task resumes at its checkpoint.
- Permanent failures and exhausted attempts end the task with a failed outcome and a visible error.
- A crash or process shutdown leaves the task and its conversation durable. Reopening the storage resumes the task and the agent run. Completed tool calls and turns are not repeated; an in-flight model request is treated as a failed attempt under Pi's retry policy.
- `pi-durable`'s restart limit bounds crash loops. A task that keeps cutting off its process ends instead of running forever.
- A workspace is reused within one attempt so a resumed conversation finds its files. A new attempt gets a fresh checkout.

### Cancellation

- `@pig cancel` on a GitHub issue or pull request aborts live job tasks anchored to **that issue or pull request** (including console-originated `work` jobs whose generated anchor issue matches that number), leaving jobs on other issues and pull requests untouched. Console/WeChat `pig.cancel` dispatches cancel all live repository jobs when no anchor is given, or only the specified issue/PR when `anchor` and `anchorType` are provided; in both cases console cancellations record their answer on the job record and post no GitHub comment. The cancel command itself is never aborted.
- Aborting a job cascades to its owned agent conversation, then runs the job's abort handler in a fresh invocation. The handler posts a cancellation comment, releases any held concurrency slot, and commits an aborted outcome.
- A cancelled job's successor in its lane proceeds, and if it held (or had reserved) a concurrency slot, that slot transfers immediately in FIFO order to the next live queued waiter.

### Checkpoints

Handlers persist checkpoints for irreversible steps:

- A work job records its anchor, write target, base ref, and base commit before pushing.
- A PiG-created anchor issue number is recorded before the workspace is prepared.
- A work PR update records the pushed commit before PR bookkeeping.
- A review records the posted review URL after the review succeeds, and also detects a review already posted by PiG for the same head commit before posting again.

Retries resume from the checkpoint rather than rebuilding completed work.

### Progress reporting

- Work and manual review jobs post one progress comment, then edit it instead of adding comments. A console command whose result is informational posts no GitHub comment and is answered in the console.
- Automatic reviews add an 👀 (`eyes`) reaction to the pull request while running and remove it when finished, skipped, or failed; they stay otherwise silent until the review is posted.
- Failures update the progress comment with the actionable error; automatic reviews fail silently to avoid noise on every push.
- Job status, request, events, and progress-comment ID are available to the operator over an authenticated admin endpoint.

## 4. Work requests

A work request targets an issue or a pull request.

**Write target**:

A work request names its write target explicitly. The target is part of the command; it is never inferred from the instructions and never chosen by the agent. The agent produces only the change set. PiG decides the branch, the base, whether a push is forced, and which pull request is created or updated.

| Anchor | Target | Branch | Forced on retry | Pull request |
| --- | --- | --- | --- | --- |
| Issue | `new` | `<prefix><issue>-<slug>-<job>` from the default branch | Yes | New pull request closing the issue |
| Pull request | `head` | The pull request's head branch | No | The same pull request |
| Pull request | `patch` | `<prefix><pr>-patch-<job>` from the recorded head commit | Yes | New draft pull request based on the pull request's head branch |

- `head` is the default for a GitHub-originated command on a pull request, matching `@pig fix` semantics.
- A console command that asks PiG to create its anchor always uses the `new` target: a branch from the default branch and a pull request that closes the new issue.
- `patch` puts PiG's changes on a PiG-owned branch above the pull request head. It never rewrites the contributing branch, never pushes to it, and never rebases.
- `patch` is the only target that works for a fork pull request, because the new branch belongs to the base repository.
- An already published patch branch stays as it is if the parent head moves. A new command is needed to rebase or extend it; the job reports the patch branch as stale instead of silently rewriting it.
- Force is allowed only for the branches PiG names deterministically (`new` and `patch`). A pull request's head branch is never force-pushed.
- The job checkpoint records the target, the base ref, and the base commit, so an attempt resumes against the same base and the outcome is auditable afterwards.

**On an issue**:

- PiG checks out the default branch into an attempt-specific workspace, creates a branch under the configured prefix, runs the agent, commits, pushes, and opens a pull request.
- The branch name is deterministic for the job, so retries update the same branch with a force push.
- The PR body closes the issue (unless the agent already wrote a closing reference) and credits the requester.
- If the agent changes nothing, no branch or PR is created and the progress comment says so.
- Closed issues are rejected.

**On a pull request, with the `head` target**:

- PiG only updates same-repository head branches. Fork branches are rejected with an explanation, because the installation token cannot push to the fork, and the message points at the `patch` target instead.
- PiG commits to the existing head branch without force-pushing. A rejected non-fast-forward push fails and may be retried.
- If the head commit changed while PiG was working, the attempt fails as retryable and restarts from the new head instead of pushing a stale base.
- Closed or merged pull requests are rejected.
- If the agent changes nothing, no commit is pushed.
- Review-thread commands include the file, line, and inline comment as context.

**Agent constraints**:

- The agent works in a throwaway checkout. It must not commit, amend, rebase, push, create pull requests, touch `.git/`, or use `.pig/` except for its result file.
- When `DEEPSEEK_API_KEY` and/or `EXA_API_KEY` is configured on the **Node host**, `work` and `review` jobs also receive host-side `web_search` and `web_fetch` tools backed by DeepSeek's Search/Fetch APIs with optional Exa fallback (`src/durable/web-tools.ts`). In Cloudflare full-mode runner briefs, web tools are intentionally omitted so external search API keys never leave Cloudflare.
- PiG, not the agent, commits and pushes.
- Workflow file changes (`.github/workflows/**`) are reverted before commit unless `work.allow_workflow_changes` is true and the GitHub App has the Workflows permission. The PR body/comment records any reverted files.
- The PR title/body and commit message come from the agent's structured result when available; PiG falls back to the issue title and final agent message.
- No pull request is opened for an empty change set.

## 5. Reviews

- On the Node host, the pull request head is checked out read-only. The review agent can read, search (`grep`/`find`), and list files, and write only `.pig/review.json`; it has no shell. When `DEEPSEEK_API_KEY` and/or `EXA_API_KEY` is configured on the Node host, it also receives host-side `web_search` and `web_fetch` tools while keeping the repository read-only.
- On the Node host, PiG writes a size-capped copy of the unified diff (with an explicit truncation note when capped; never inlined into the prompt) to `.pig/context/pr.diff` along with PR metadata and changed-file stats. Diffs larger than 5 MiB are skipped for automatic reviews and rejected with a permanent error for manual reviews (in both Node and Cloudflare brief modes).
- In Cloudflare full mode, when `PIG_RUNNER_SANDBOX=apple-container` is enabled on the runner host, each review brief runs inside its own ephemeral, offline (`--network none`), immutable (`--read-only`, `--tmpfs /tmp`, `--cap-drop ALL`, `:ro` bind mount of `/work`) Linux microVM with full `bash` (`git diff`, `git log`, `git blame`, `git show`, `rg`), read-only `git_diff`, and structured `submit_review` (zero write access to `/work`, zero external search keys). Without a microVM sandbox, review agents get no shell and use the read-only, shell-free `git_diff` tool directly against the local repository mirror. A review is one pass over the whole pull request, however many commits it has: PiG validates every inline finding against the full PR diff index and posts a single GitHub review. If a review brief reaches `maxTurns` before submitting, the runner automatically grants a short wrap-up pass on the same durable conversation so verified findings are still emitted.
- Findings are structured, with file path, line, side (`RIGHT` for new lines, `LEFT` for removed lines), severity (`blocker`, `issue`, `nit`), and Markdown body.
- Only findings that map to a real line in the diff are posted inline. Others are listed in the review body with a reason.
- Duplicate findings are removed. Inline findings are capped by `review.max_findings`.
- If GitHub rejects inline comments, PiG retries as a single review body. A review is never partially lost.
- Default verdict is `COMMENT`. `REQUEST_CHANGES` is only emitted according to `review.request_changes_on` (`blocker`, `any`, or `never`). `APPROVE` is only possible when `review.allow_approve` is true and there are no findings.
- Reviews are posted against the live head commit. Automatic reviews whose recorded SHA no longer matches are skipped, not posted against stale code.
- A review that already covers the pull request's current head commit is not repeated (for both automatic and bare explicit requests), unless the earlier review was dismissed or the explicit request supplies a custom focus or inline review-thread context; skipped explicit requests reply with the existing review link instead of running the agent again.

## 6. Repository configuration

`.pig.yml` on the default branch tunes behavior. An absent file means all defaults. Invalid values produce warnings and fall back per-field. The file is read no more than once per five minutes per repository.

```yaml
version: 1

agent:
  model: anthropic/claude-sonnet-4-5  # optional; overrides PIG_MODEL
  thinking: high                      # optional; overrides PIG_THINKING
  timeout_minutes: 30                 # capped by the operator's PIG_JOB_TIMEOUT_MINUTES

review:
  auto: true
  skip_drafts: true
  request_changes_on: blocker   # blocker | any | never
  allow_approve: false
  max_findings: 30              # 1..50

work:
  branch_prefix: pig/           # must end in /
  allow_workflow_changes: false

permissions:
  allow: []                     # extra GitHub logins allowed without write access
```

Configuration is trusted only from the default branch. A PR cannot change PiG's behavior until it is merged. `.pig.yml` is parsed with a small subset parser supporting block mappings, single-line scalars, and block or inline lists rather than flow mappings (`{a: b}`), multi-line scalars (plain or block), anchors, aliases, or merge keys.

## 6.1 Deployment hosts

PiG has one durable job model and two hosts.

**Node host (full):**

- One process owns one SQLite storage.
- The HTTP server verifies webhooks from the raw body with `node:crypto`.
- Work, review, and control jobs run with Node execution tools, local Git operations, and model calls.
- Retry sleeps use the harness's timers. A graceful shutdown leaves unfinished tasks durable for the next process.

**Cloudflare host (experimental):**

- A Worker verifies webhooks with WebCrypto, pre-filters non-actionable events with `planWebhook` without waking a Durable Object, and routes actionable events to their repository Durable Object.
- The Durable Object owns `pi-durable` SQLite storage and the `pig.job` task. It hibernates while idle and uses its alarm to wake for stored task deadlines and in-flight work.
- It converts a PKCS#1 App key to PKCS#8 at startup, because the Workers runtime signs with WebCrypto, which accepts only PKCS#8.
- Without a coding runner, it runs as an **orchestration host**: control jobs work, a natural-language mention is classified and answered by a model, work and review become a single notice naming the missing execution host, and automatic reviews are ignored. The notice never claims that natural language needs a model, because it does not. A model call is one HTTPS request, so it needs no execution host; only code changes and reviews do.
- Both hosts execute coding work through one contract: the job builds a structured brief (prompt, model, turn/time budget, checkpoint-relevant inputs), and the host runs it in-process (Node) or hands it to the runner (Cloudflare full mode). A host difference is where the agent loop runs, never what a job means, what an attempt may commit, or where a checkpoint is written. Both hosts also assemble one runtime: a host supplies its storage and how a coding brief executes (`local`, `remote`, or none), and that single value decides the task name, the installed tool extensions, and whether a coding request becomes a notice.
- With `PIG_RUNNER_TOKEN` it runs in **full mode**: the Durable Object remains the sole authority for webhook verification, authorization, repository serialization, job checkpoints, verification, progress comments, and GitHub publishing. Coding (`work`) and `review` execution runs as structured briefs inside the runner's embedded `pi-durable` runtime, communicating only with the Worker (`GET /api/runner/connect`, `POST /api/runner/complete`, and the authenticated streaming model proxy `POST /api/runner/model-proxy/<provider>/*`).
- State and admin listing are partitioned per repository. One repository is one Durable Object and one storage owner.
- A repository has exactly one key: its `owner/name` lowercased. GitHub treats names case-insensitively, but PiG keys Durable Object routing, task records, repository chains, command and delivery idempotency keys, and runner briefs by the string itself, so admitting `Acme/App` and `acme/app` as different keys would split one repository into two halves that block on each other's chain and never see each other's jobs. Every route folds the name through `repoKey` before using it as a key: webhook payloads, `/api/dispatch` claims, admin queries (a different spelling still reads the same state), and the runner's configured repository list. Only keys are folded; every user-facing spelling — issue and comment bodies, review text, clone URLs, checkout names — comes from the GitHub API. A record written before this change keeps the spelling it was admitted with, and the two hosts inherit that differently. The Node host keeps one storage for every repository, so its older records stay listed, readable, and cancellable, and the only loss is the serial chain, which restarts; drain that repository before upgrading. On Cloudflare the Durable Object id is the key itself, so a repository whose GitHub name has uppercase letters routes to a new object after the upgrade and the old object's deliveries, commands, chain tail, and checkpoints become unreachable: drain and re-admit such a repository, and expect its progress comment to be recreated.
- The Durable Object is the authoritative job record; the runner keeps only an idempotent `briefId`-keyed local `pi-durable` execution state and a persistent bare Git mirror cache so it can run a brief's tools in parallel locally with one dispatch/report round-trip per brief. Both are keyed by `repoDigest`: a SHA-256 of the canonical repository name truncated to 128 bits, because a mirror directory and a brief id both have to stay well inside a filename limit and neither should carry the repository name into a path, a key, or a log line. Since they are keyed this way, changing either key invalidates caches rather than state: after such a change every repository clones again once, the previous `_mirrors/<key>.git` directory is left behind (mirrors have no expiry, unlike brief directories), and a brief dispatched just before the change misses its cached result and is re-run.

**Remote coding runner:**

- A separate trusted Node service, started with `npm run runner`.
- Authenticates callers with `PIG_RUNNER_TOKEN` and communicates solely with the Cloudflare Worker (plus short-lived GitHub installation tokens for `git fetch`/`git push`). One runner serves one instance: a Durable Object accepts one socket per repository and closes the older one as superseded, so a second runner on the same repository would take it over in a loop. A superseded runner backs off to at most five minutes rather than contesting it.
- Carries no repository list: it asks `GET /api/runner/repos` which repositories the instance serves and keeps one WebSocket per repository, re-reading the list every minute so installing PiG on another repository needs no runner change. A newly installed repository becomes visible within about two minutes (one minute of runner refresh plus one minute of Worker caching), during which a job for it waits rather than fails. The answer says whether it is complete: one installation that cannot be listed is reported and skipped, and a runner that receives a partial answer only adds repositories, because dropping one on a GitHub hiccup would churn a socket and delay work that is still queued. The answer is `PIG_REPOS` when the instance claims repositories, and otherwise the repositories its App installation can reach.
- Embeds a local SQLite `pi-durable` runtime (`src/runner/brief-runtime.ts`) with parallel local tool execution (`toolExecution: "parallel"`), configurable brief concurrency (`PIG_RUNNER_MAX_BRIEFS`, default `5`), `briefId` idempotency (with 24-hour result retention pruning), reference-counted ephemeral token masking, cancellation (`cancel-brief`), bounded `turn_limit` review wrap-up, optional per-brief Apple Container Linux microVM sandboxing (`src/runner/sandbox.ts`, `PIG_RUNNER_SANDBOX=apple-container`: offline `--network none` read-only microVM for review `bash`, ephemeral writable microVM for work `bash` which intentionally retains default container networking for package/build tooling while holding zero credentials, checkout-bounded `realpath`-verified host file tools, plus PID-scoped startup reaping of orphaned `pig-sbx-p<pid>-*` VMs), and a persistent per-repository bare Git mirror cache (`_mirrors/`) for fast isolated full-history checkouts.
- Routes all model API calls through the Worker's `/api/runner/model-proxy/<provider>/*` endpoint authenticated with `PIG_RUNNER_TOKEN`; the Worker injects real upstream provider/gateway credentials and streams responses back, so the runner never holds model provider keys, the App private key, or admin secrets.
- Runs a brief end to end: mirror fetch, isolated checkout, agent conversation, and the post-agent Git step. The commit, workflow-revert, force, and stale-head rules are shared with the Node host, so a brief cannot mean two different things per host.
- Has one transport direction: the runner calls the Worker, never the reverse. It keeps one Hibernating WebSocket per repository open (`GET /api/runner/connect?repo=...`, keyed by the canonical repository name so one repository cannot open two sockets), which the Worker routes to that repository's Durable Object; the DO pushes pending briefs concurrently over the socket, and the runner executes them locally and posts results back via `POST /api/runner/complete`. A runner needs no reachable endpoint and no tunnel, so there is nothing to scan.
- Runner calls are recorded in a durable multi-slot queue before hand-off, together with delivery timestamps, so a running brief and a cancellation can be in flight at once while preserving at-most-once dispatch across DO restarts.
- The runner reports a finished call until PiG accepts the report, for about as long as the attempt is willing to wait. It never re-runs the operation to recover a lost report: the operation already happened, so an unreported result ends the attempt instead.
- Idle runner sockets use Cloudflare's WebSocket Hibernation API with `setWebSocketAutoResponse("ping", "pong")`, so an idle repository Durable Object hibernates at zero duration cost while staying ready for instant push delivery.
- Receives short-lived GitHub installation tokens for clone/push; it never receives model provider keys or the App private key.
- Treat it as an execution host with the same trust level as the Node host's agent tools. Isolate it from unrelated secrets and data.

Both hosts share command planning, admission records, job documents, per-repository chaining, retries, cancellation, checkpoints, and progress comments. The orchestration-only mode registers the same job task under the `pig.orchestration` name with no coding host, so it admits, authorizes, resolves intents, and answers, but never executes a coding brief; Worker-compatible code may still be bundled for full mode.

## 6.2 Model selection

The operator picks the model, never the agent.

- Resolution order is repository `.pig.yml` `agent.model`, then `PIG_MODEL`, then the first model whose provider has credentials. `PIG_THINKING` and a `:thinking` suffix set the thinking level. An unresolvable model fails the job before any work starts and is reported with the models that were available.
- Models come from Pi's catalog for every provider with credentials in the process, and from one optional declaration: `PIG_MODEL_GATEWAY` describes an OpenAI-compatible endpoint and the models it serves. The console has its own declaration, `PIG_CONSOLE_MODEL_GATEWAY`, because it holds none of a worker's credentials.
- The declaration is one JSON object with `baseUrl`, `apiKey`, and a non-empty `models` list. A model entry is a bare id or an object with `id` plus optional `alias`, `name`, `reasoning`, `input`, `contextWindow`, `maxTokens`, and `cost`.
- A declared model is exposed as `gateway/<id>` and is usable without any provider credential in the environment.
- `alias` names a `<provider>/<model>` entry in Pi's catalog whose specification the model inherits. Precedence is an entry field, then the alias, then the defaults. Only a catalog entry served over OpenAI chat completions contributes request-level compatibility, so an alias never makes PiG send a protocol the endpoint cannot relay.
- The declared list is authoritative. PiG does not query the endpoint for models, so an undeclared model is not selectable.
- A malformed declaration fails startup by naming the offending field rather than falling back to another model.
- The gateway URL and key stay in the process that calls models. They are not passed to agent shells, the runner, or the console.
- Prompt-cache retention is tuned per conversation lifetime: GitHub jobs and classifications request `"short"` cache retention, while continuing WeChat iLink conversations request `"long"` when the model catalog advertises long cache support (`promptCache.long` without `compat.supportsLongCacheRetention === false`). Prompt-cache usage summaries (`requests`, token counts, cache hits/misses, estimated cost) are recorded on job and iLink turn documents.

## 7. Safety and isolation

- Webhooks require a valid `X-Hub-Signature-256` HMAC. Unsigned or stale deliveries are rejected before parsing. The Node host uses `node:crypto`; the Cloudflare Worker uses WebCrypto.
- Authorization happens server-side per job. `.pig.yml` may grant named users, but only writers can change that file on the default branch.
- A command that does not originate from GitHub carries only a claimed actor. PiG verifies that login's repository permission with the GitHub API before running and never trusts a console's claim about who may start work.
- Bot-authored work stays attributable: the anchor issue and the pull request name the login the job was requested for.
- PiG never pushes to the default branch and never force-pushes an existing pull request branch. It force-pushes only the work branches it names deterministically (`new` and `patch`).
- Host Git operations use a short-lived askpass file created around the operation and removed afterwards. Hooks and credential helpers are disabled; the local Git config is reset after agent work; pushes use an explicit repository URL.
- Agent shell commands receive a minimal environment: system basics, `CI`, and Git no-prompt guards. `PIG_*`, `GITHUB_*`, `GH_*`, model provider keys, and unrelated host secrets are not inherited. The remote runner applies the same environment to its shell tool. As defense-in-depth, known host, runner, and installation secrets are masked (`[secret]`) from tool outputs (including streaming bash output) before they reach durable logs or model contexts.
- The Cloudflare runner is authenticated by `PIG_RUNNER_TOKEN`, must be behind HTTPS, and executes agent work in its own per-job checkouts. It receives short-lived GitHub installation tokens only; model and App credentials stay out of runner tool environments.
- Review agents have no shell and may write only `.pig/review.json`.
- The in-process agent can still read files the PiG process can read. Run PiG in a container or dedicated host, as a non-root user, with only the data volume mounted.
- The agent's process group is cleaned up when a bash tool call exits.

## 8. WeChat iLink channel and Dispatch API

PiG serves two external entry channels from one Cloudflare Worker + Durable Object (`pi-durable`) kernel:

1. **GitHub repositories** — native HTTPS webhooks routed to per-repository `RepoDurableObject` instances, optionally backed by a coding runner.
2. **WeChat 1-on-1 private chat (iLink Bot)** — Tencent's pull-based `getupdates` long poll bridged by a thin stateless cloud relay to per-account `IlinkDurableObject` instances.

### 8.1 Stateless iLink relay and Durable Object split

- **Stateless relay (`src/ilink/relay/`)**: holds the single `getupdates` long poll against `ilinkai.weixin.qq.com`, normalizes 1-on-1 messages (skipping bot and group messages), optionally downloads and AES-128-ECB decrypts inbound media to the Worker's R2 bridge, pushes signed batches to `/api/ilink/<account>/updates`, and proxies outbound `sendmessage` / `sendtyping` calls so all iLink traffic leaves from one IP. It stores no state on disk.
- **Per-account `IlinkDurableObject`**: shares the Worker's model runtime (`builtinModels()` + `PIG_MODEL_GATEWAY`), SQLite prefix opener, and serialized `AlarmScheduler` via `src/cloudflare/do-host.ts`. It stores bot credentials, the `get_updates_buf` cursor, per-sender `context_token`, message deduplication records, continuing ownerless `pi-durable` conversations, and `ilink.turn` tasks.
- **Dual-mode outbound delivery**:
  - When `PIG_ILINK_RELAY_URL` is configured, the DO pushes replies directly to the relay over signed HTTPS (`RelaySender`).
  - When `PIG_ILINK_RELAY_URL` is omitted, the DO holds replies in `OutboxBridge` and the relay polls `/api/ilink/<account>/outbox/poll` + `/outbox/ack` **on demand** only while turns are active (and sleeps locally during retry backoffs), requiring no inbound port or TLS certificate on the relay host while letting an idle `IlinkDurableObject` hibernate completely.
  - While credentials are active, the relay does not periodically poll `/state` or commit empty `getupdates` cursor advances to the DO; it keeps empty-poll cursor progress in memory until real messages arrive (or refreshes on startup, `SIGHUP`, session expiry, or cursor mismatch).
- **Optional R2 media bridge**: when `ILINK_MEDIA` (R2Bucket) is bound, signed `PUT/GET /api/ilink/<account>/media/<key>` routes handle decrypted media directly at the Worker edge without loading binaries into DO memory.

### 8.2 iLink invariants and cross-channel GitHub tools

- Every request between the relay and the Worker/DO (in both directions, including binary media uploads) is signed with HMAC-SHA256 over timestamp, method, path, and raw bytes (`X-PiG-iLink-Timestamp`, `X-PiG-iLink-Signature`) with a 5-minute skew window.
- `POST /api/ilink/<account>/updates` commits message deduplication (`messageId`), sender allowlist checks, latest `context_token`, per-peer task chaining, and cursor compare-and-swap atomically, then returns `200` immediately without waiting for model execution.
- By default, only the WeChat account that scanned the QR code (`ownerUserId`) may start model turns. Operators may override this with `PIG_ILINK_ALLOW_USERS` (comma-separated IDs or `*`).
- Each sender has a continuing `pi-durable` conversation; turns for one sender are chained in message order. Consecutive normal messages from the same sender—whether arriving in the same update batch, while an earlier turn is still running, or within the durable coalesce window (`PIG_ILINK_COALESCE_MS`, default 1500 ms; `0` disables the debounce delay; bare image/file/video messages wait up to `PIG_ILINK_MEDIA_COALESCE_MS`, default 8000 ms, and wake early via a durable task signal as soon as follow-up text, voice, or a command arrives)—are coalesced into a single turn (combining text and media attachments up to bounded per-turn limits) while keeping individual `messageId` deduplication intact. Control commands (`/new`, `/help`) are never merged with surrounding messages and preserve strict message order; `/new` resets the conversation context and `/help` responds without invoking a model.
- Replies are formatted to plain text, split into WeChat-sized chunks (respecting both character and 16 KB UTF-8 byte limits), and checkpointed per chunk (`delivered` count + deterministic `clientId`) so retries never duplicate already-sent chunks. `sendmessage` verifies a returned `message_id` (detecting silent holds), retries rejected `context_token`s with a fresher token or tokenless before treating `-14` as an account-wide session expiry, preserves uint64 message IDs as strings, and enforces a trusted WeChat CDN allowlist with bounded manual redirects on media downloads.
- When iLink returns session-expired (`errcode: -14`), the relay reports `status: "expired"` to the DO and pauses polling until fresh credentials are stored via `npm run ilink:login`.
- **Cross-channel GitHub dispatch**: when `PIG_ILINK_GITHUB_ACTOR` (or a single login in `PIG_ALLOWED_ACTORS`) is configured and `REPOS` is bound, `IlinkDurableObject` equips the WeChat assistant with idempotent tools (`github_list_jobs`, `github_dispatch_work`, `github_dispatch_review`, `github_cancel_jobs`) that call `RepoDurableObject` directly inside Cloudflare using deterministic dispatch keys (`ilink:<taskId>:<callId>`). `RepoDurableObject` remains the sole authority for GitHub credentials, allowlists, and repository permissions.
- **Live web tools**: when `DEEPSEEK_API_KEY` and/or `EXA_API_KEY` is set on the host, `IlinkDurableObject`, `work` jobs, and `review` jobs all share the host-side `web_search` and `web_fetch` tools (`src/durable/web-tools.ts`, re-exported for iLink by `src/ilink/web-tools.ts`) calling DeepSeek's official `/v1/tools/search` and `/v1/tools/fetch` APIs with optional Exa fallback (`/search` and `/contents`) directly over HTTPS.
- **Authenticated Dispatch & Read API**: `POST /api/dispatch`, `GET /api/capabilities`, `GET /api/jobs`, and `GET /api/ilink/<account>/turns` remain available behind `PIG_ADMIN_TOKEN`. Dispatch is at-least-once and deduplicated by `dispatchKey` at admission.

## 9. Limits and non-goals (v1)

- Single GitHub host (github.com); GitHub Enterprise Server is not configured.
- One process or Durable Object owns one `pi-durable` SQLite storage. There is no cross-process locking or horizontal scaling. High availability comes from restart/hibernation and durable resume, not from replicas.
- The Cloudflare full mode still needs a runner execution host; state is serverless, execution is not part of the Durable Object.
- The Cloudflare host runs work/review only in full mode, which requires the separate coding runner. Without it, coding commands are notices.
- The app depends on an **experimental** `pi-durable` API. Upgrades may require data migrations; PiG pins an exact version.
- PiG ships no UI of its own. GitHub comments, reviews, an authenticated read API, and an authenticated dispatch API are the interface. An operator console may exist outside PiG, but PiG never depends on one, and losing it loses no work.
- PiG does not interpret a request to decide where a change lands. A work target is always explicit in the command.
- The Cloudflare host has no global admin listing across repository Durable Objects.
- No package publishing, deployment automation, merge queues, or issue triage.
- No continuation of the same Pi conversation across separate commands. Every job attempt starts a fresh conversation, while a crash within an attempt resumes it.
- Automatic review is one pass; PiG does not re-review its own fixes explicitly.
- Repository configuration cannot install extensions or arbitrary commands for the agent.
- Durable delivery and command records grow with webhook history; v1 does not prune them.
