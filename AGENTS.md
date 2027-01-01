# PiG

Guidance for agents working in this repository. The product contract is [ARCHITECTURE.md](ARCHITECTURE.md); keep behavior there in sync when changing user-visible behavior.

## Commands

```bash
npm ci
npm run check         # typecheck + Cloudflare typecheck + node:test
npm run tla           # run TLC on spec/*.tla (requires Java 11+ and tla2tools.jar)
npm run build         # tsc to dist/
npm run dev           # node --watch src/main.ts
npm run cf:typecheck  # typecheck the Worker/Durable Object host
npm run cf:dry-run    # bundle the Worker without deploying
npm run runner        # run the trusted remote coding runner
npm run ilink:login   # scan WeChat QR code and store iLink credentials in the DO
npm run ilink:relay   # run the stateless WeChat iLink long-poll relay
```

Tests use `node --test` with Node's TypeScript type stripping. Import source files with explicit `.ts` extensions; `rewriteRelativeImportExtensions` converts them on build.

## Layout

- `src/main.ts` — startup, shutdown, harness failure handling, wiring.
- `src/server.ts` — HTTP routes: webhook, health, admin.
- `src/webhooks/` — raw-body signature verification (Node and WebCrypto), command parsing, webhook planning, repository extraction.
- `src/durable/` — pi-durable app: one runtime assembly (`runtime.ts`) whose `CodingHost` value alone makes a host local, remote, or orchestration-only; the `pig.job` task (registered as `pig.orchestration` on a host with no coding host), admission, docs, model resolution, tools, agent adapter, remote workspace/tools, and host runtimes.
- `src/cloudflare/` — Worker, shared DO host (`do-host.ts`), per-repository `RepoDurableObject`, per-account `IlinkDurableObject`, alarms, WebCrypto verification.
- `src/ilink/` — WeChat iLink Bot protocol client, message normalization/chunking, WebCrypto HMAC signing, dual-mode outbound delivery (`RelaySender` + zero-port `OutboxBridge`), cross-channel GitHub tools (`github-tools.ts`), durable `ilink.turn` runtime, edge/DO/R2 HTTP handlers, and stateless cloud relay + AES-128-ECB media crypto + QR login CLI (`src/ilink/relay/`).
- `src/dispatch/` — idempotent dispatch planning, capability declarations, and admission glue (used by `/api/dispatch` and WeChat → GitHub tools).
- `src/runner/` — trusted remote coding runner for Cloudflare full mode.
- `src/jobs/` — GitHub job handlers (work/review/control), the single coding execution port (`src/jobs/brief.ts`), contracts, errors.
- `src/github/` — App clients, repository metadata, `.pig.yml` loading.
- `src/git.ts` — host Git operations, askpass lifecycle, workflow guard, config reset.
- `src/diff.ts` — pure helpers with unit tests.
- `src/secrets.ts` — tool-output and streaming secret masking (Workers- and Node-safe).
- `src/search.ts` — Node-only checkout-bounded `grep`/`find` (never imported by `src/cloudflare/`).
- `spec/`, `scripts/tlc.ts` — TLA+ models (`OutboundRunner`, `IlinkOutbox`, `JobChain`) and TLC runner.

## Project skills

Detailed, task-routed guidance lives in [`.agents/skills/`](.agents/skills). Load the relevant skill before large changes:

- `pig-architecture` — hosts, modes, request flow, state/execution split.
- `pi-durable` — Pi Durable 1.5 runtime patterns (services, console, subagents, evolution, version boundary) plus this repo's engine map.
- `pig-cloudflare-runner` — Worker/DO host, alarms, deployment, runner protocol, remote tools.
- `pig-github-git-safety` — GitHub App contract, handlers, review invariants, Git safety.
- `pig-testing-debugging` — commands, test harnesses, known failures, verification checklists.

Keep skills in sync when architecture, deployment, or debugging knowledge changes.

## Invariants

- Webhooks must be verified from the raw body with `X-Hub-Signature-256` before parsing.
- Admission must commit the delivery record, command record, repository chain, and job task atomically before the webhook returns `202`.
- Keep delivery/command idempotency keys stable. Replaying a delivery must not start work twice.
- Work jobs stay serialized per repository on the `work` lane; review jobs serialize per PR (`review:pr:<number>`) and run concurrently across PRs up to `PIG_MAX_CONCURRENT_REVIEWS` (default `5`) via a persisted per-pool FIFO waiter queue (`RepoDoc.poolWaiters`) and direct `PoolSlotSignal` slot transfer (with a staggered crash-recovery backstop deadline). Control jobs bypass all lanes and pools, and GitHub `@pig cancel` cancels only live jobs for the current issue/PR (console `pig.cancel` cancels the whole repo unless `anchor` + `anchorType` are provided).
- Use `pi-durable` tasks, conversations, and documents for all durable state. Do not add a parallel queue or lease layer.
- One process or Durable Object owns one `pi-durable` storage. Do not open the same database from multiple app processes.
- Persist checkpoints for irreversible steps: the pushed commit before PR finalization and the review URL after posting a review.
- Agent conversations are owned by their job task, one per attempt. Reuse the stored conversation and request ID when resuming the same attempt.
- Work and review handlers build one brief and call `context.brief`; only a host's `BriefRunner` (`src/durable/local-brief.ts`, `src/durable/remote-brief.ts`) executes it. Never re-add a second handler path that runs an agent or touches a workspace directly.
- Post-agent work rules — result parsing, `.pig` stripping, workflow revert, commit message, force policy, stale-head retry — live in `src/jobs/work-artifact.ts` and run over a `WorkArtifactWorkspace`. Both hosts use it; do not duplicate them per host.
- Do not pass `PIG_*`, `GITHUB_*`, `GH_*`, model provider keys, or unrelated host secrets to agent shell commands. Use `buildShellEnvironment` and `createBashTool({ prepare })`.
- Review conversations get no host shell and may write only `.pig/review.json` through `ReviewTools` (or submit via `submit_review`). Review shell access is permitted ONLY when isolated inside a per-brief offline, read-only microVM sandbox (`src/runner/sandbox.ts`: `--network none`, `--read-only`, `--cap-drop ALL`, `:ro` bind mount, zero secrets).
- Host Git operations must not run repo hooks or credential helpers; use the existing `runGit` path and reset local config after agent work. Never construct a push URL with a token in it.
- Never push to the default branch or force-push an existing PR head branch. Only PiG-named deterministic work branches (`new`, `patch`) may be force-pushed.
- Every work and review job is anchored to a real GitHub issue or PR; control jobs are repository-scoped. PiG may create the anchor itself as a checkpointed, marker-idempotent step, and that is the only issue PiG creates on its own.
- The work write target (`new`, `head`, `patch`) is explicit in the command. The agent never chooses a branch, base, force, or target PR; a target is never inferred from instructions.
- `PIG_REPOS` claims the repositories an instance serves; a delivery for another repository is ignored before admission. `PIG_ALLOWED_ACTORS` is checked the same way: an actor outside it is ignored, not merely unauthorized, so no task, model call, or cost is incurred.
- A command from outside GitHub carries only a claimed actor. Verify that login's repository permission with the GitHub API; an external console holds no GitHub credential and its token never authorizes a job.
- Console dispatch is at least once: the worker deduplicates by dispatch key at admission. Never add a second queue, lease, or ack layer, and never resolve an unknown outcome by resending blindly. An unknown outcome is a dispatch-key lookup.
- A worker's transport is declared (inbound or outbound), never negotiated. Console pending records are delivery attempts, not authoritative state; the consumed cursor lives on the worker.
- An operator console is a separate application with its own storage and never shares a database with a worker. Registration requires an explicit one-time enrollment token; reachability never registers a worker. The console knows workers only through their capability declaration.
- The console's natural-language layer only produces proposals: it has no dispatch path, it drops proposals the worker would reject, and a person still confirms before anything is sent.
- The Cloudflare orchestration path must not execute coding tasks. It may call a model (a model call is one HTTPS request) so it can resolve a natural-language mention and answer it, but it must not use the local Node workspace, `git.ts`, or `NodeExecutionEnv`. Work and review still require an execution host.
- The Cloudflare full mode uses the same `pig.job` task; coding (`work`) and `review` jobs dispatch structured briefs to the runner's embedded `pi-durable` runtime (never a local `ExecutionEnv` inside the Worker), while the Durable Object remains the sole authority for GitHub credentials, orchestration, verification, and publishing.
- Runner model requests must proxy through the Worker's authenticated `/api/runner/model-proxy/<provider>/*` endpoint; never pass model provider keys, the App private key, or admin secrets to the runner or its shell.
- Map `harness.wake()` and stored task deadlines to the Durable Object alarm. Alarms are at-least-once; keep admission and task phases idempotent.
- One Durable Object owns one repository storage. Do not open the same DO SQLite from another process.
- Keep `PIG_TABLE_PREFIX` and `PIG_ILINK_TABLE_PREFIX` stable; changing them does not migrate existing state.
- The iLink relay must remain stateless: bot credentials, `get_updates_buf` cursor, `context_token`, and conversation history live in `IlinkDurableObject`, never on the relay's disk. All relay ↔ Worker traffic (including R2 media uploads) must be signed with HMAC-SHA256 (`X-PiG-iLink-Timestamp` + `X-PiG-iLink-Signature`).
- `src/cloudflare/` must never import `src/ilink/relay/` (Node-only HTTP server, `media-crypto.ts`, CLIs). Verify with `npm run cf:dry-run`.
- WeChat → GitHub tools (`src/ilink/github-tools.ts`) must pass deterministic dispatch keys (`ilink:<taskId>:<callId>`) and the operator-configured actor login to `RepoDurableObject`; `RepoDurableObject` remains the sole authority for GitHub credentials and permission checks.
- Remote workspace IDs must include the repository and task ID; never key runner checkouts by task ID alone across repositories.
- The runner only calls the Worker; the Worker never dials it. The runner holds no repository list of its own: it asks `GET /api/runner/repos` and keeps one Hibernating WebSocket per repository that answer names, re-reading it while it runs. `POST /api/runner/complete` returns results. Do not add an inbound transport or an HTTP poll loop back; `PIG_RUNNER_TOKEN` on the Worker is the only full-mode switch.
- The runner authenticates with `PIG_RUNNER_TOKEN`, validates every path inside the checkout, uses the sanitized shell environment, and receives only short-lived GitHub installation tokens for clone/push.
- Do not send model provider keys, the App private key, or admin secrets to the runner or its shell.
- The runner is a trusted execution host. Keep it behind HTTPS and isolate it from unrelated secrets and data.
- Persist one progress comment per job and edit it; do not add a comment per attempt.
- Revert `.github/workflows/**` edits when workflow changes are not allowed.
- Keep user-facing behavior documented in `ARCHITECTURE.md`, not in code comments.

## Code style

- Descriptive function and variable names; split logic into small named helpers.
- Avoid comments that restate code. Comment only non-obvious reasons.
- Prefer pure functions and explicit parameters over global mutable state.
- TypeScript strict mode is on, including `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`.
- Add tests for command parsing, webhook planning, admission/idempotency, job-task retries/cancellation, orchestration admission/alarms, WebCrypto verification, the runner and remote workspace/tools, diff line mapping, model resolution, shell-env sanitization, private-key normalization, and result parsing when those change.
- Durable integration tests should use `MemoryStorage`, faux providers, and local bare Git repositories; they must not need GitHub or model credentials.
