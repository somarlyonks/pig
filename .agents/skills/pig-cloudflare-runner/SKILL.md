---
name: pig-cloudflare-runner
description: Use when changing the Cloudflare Worker/Durable Object host, alarm/wake behavior, Wrangler deployment, or the remote coding runner and remote agent tools. Covers full mode, orchestration-only mode, runner protocol, and security boundaries.
---

# PiG Cloudflare + runner

Read `references/protocol.md` before changing the runner API.

## Runner transport

The runner calls the Worker; the Worker never dials the runner. `src/runner/session.ts` is the only transport; `src/runner/brief-runtime.ts` holds the execution.

- The runner connects one Hibernating WebSocket per repository (`GET /api/runner/connect?repo=...` with `Authorization: Bearer <token>`) and answers `POST /api/runner/complete`. The Worker routes by `repo` to the repository's Durable Object, because a DO has no address of its own. No listening port, so no tunnel and no inbound firewall rule.
- There is no second (inbound) transport and no HTTP poll loop; do not reintroduce one. `PIG_RUNNER_TOKEN` on the Worker is the only switch between full mode and orchestration-only mode.
- Model proxy: `POST /api/runner/model-proxy/<provider>/*` authenticates `PIG_RUNNER_TOKEN`, injects the Worker's real upstream provider/gateway key, and streams SSE/JSON responses back so the runner holds zero model provider keys.
- `RunnerBridge` / `OutboundRunnerClient` in `src/durable/outbound-runner.ts` persist pending calls in `RunnerCallQueueDoc` (`pig.runner-calls`) so a running brief and a cancellation can run concurrently while preserving at-most-once dispatch across DO restarts.
- The call is recorded before the hand-off with a delivery time. A call already handed out is never dispatched again; an instance that inherits one drops it and logs the unknown outcome. The retired single-slot `pig.runner-call` doc is read once for that same report and then cleared, so an inherited loss stays visible instead of sitting unread.
- `RepoDurableObject` uses `ctx.acceptWebSocket(server, ["runner"])` and `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))` so an idle runner lets the DO hibernate at zero duration cost; `onCallPersisted` pushes new calls immediately over the open socket.
- The runner retries `POST /runner/complete` and never re-runs an operation whose report was lost.

## Modes

One runtime, `createCloudflareRuntime`, serves both modes; a runner transport with `runBrief` decides whether it is a coding host:

- **Orchestration-only** — no `PIG_RUNNER_TOKEN`.
  - task: `pig.orchestration`
  - control and intent classification work (a model call is HTTPS); manual work/review become a notice at admission; auto reviews are ignored.
- **Full** — `PIG_RUNNER_TOKEN` present.
  - task: `pig.job`
  - work/review/control work; model calls in the DO; coding tools via runner.

Enabling/disabling the runner changes the active task kind; old jobs of the other kind remain in storage but the active admin view does not list them.

## Files

- `src/cloudflare/worker.ts` — webhook HMAC, repo routing, admin proxy.
- `src/cloudflare/repo-do.ts` — DO class, storage, runtime choice, alarm, `ctx.abort` on harness failure.
- `src/cloudflare/config.ts` — Worker/DO config from env/secrets.
- `src/cloudflare/env.ts` — bindings and optional provider keys.
- `src/cloudflare/logger.ts` — console logger.
- `src/durable/runtime.ts` — the one app assembly (`createPigRuntime`): models, Harness, `pig.job` task, admission and inspection closures. A host passes its storage and one `CodingHost` (`local`, `remote`, or `none`), which alone decides the task name, the tool extensions, and whether coding needs a notice.
- `src/durable/cloudflare-runtime.ts` — `createPigRuntime` plus Durable Object alarm wiring (`nextAlarm`/`wake`/`resume`).
- `src/durable/alarm.ts` — `nextAlarmForTasks`.
- `src/runner/main.ts` — runner process startup.
- `src/runner/repos.ts` — served-repository answer and URL parsing.
- `src/runner/session.ts` — one WebSocket per repository, call dispatch, backoff.
- `src/runner/errors.ts` — `RunnerError`.
- `src/durable/repo-workspace.ts` — Git operations over an existing runner checkout.

## DO lifecycle

```ts
constructor(ctx, env) {
  super(ctx, env);
  void ctx.blockConcurrencyWhile(() => this.#initialize());
}
```

`#initialize`:
1. build logger/config/clients
2. copy provider keys into `process.env` (compatibility date already populates them; keep explicit common keys)
3. choose runner vs orchestration
4. `openDurableObjectSqliteStorage(ctx.storage, { prefix })`
5. create runtime with `onWake`
6. `runtime.closed` failure → `ctx.abort(...)`
7. `await this.#arm(runtime.wake())`
8. `runtime.resume()`

`onWake` must arm a recovery heartbeat while work is active and the earliest sleep otherwise. Serialize all alarm writes.

`alarm()` recomputes from `runtime.nextAlarm()` and then `resume()`. Alarms are at-least-once; keep admission/phases idempotent.

## Full mode wiring

`createCloudflareRuntime` with a runner:
- `models = createModels()` (`pi-ai`), provider keys from Worker secrets/process.env.
- `createJobTask` gets:
  - `briefRunnerFactory` → `createRemoteBriefRunner` (`src/durable/remote-brief.ts`), which forwards the brief over the transport. Its presence is what makes the task a coding host; without it the same task answers work/review with a notice.
  - no `workspaceFactory` and no `toolExtensions`: the DO runs no conversation, so it installs no coding tools
  - `runnerTransport` → the transport, used for `cancelBrief` and at-most-once dispatch
  - `taskName`: `pig.job` with a runner, `pig.orchestration` without one, so an existing deployment resumes the tasks it stored; list/cancel/inspect use the same name
- Briefs are the only coding path in full mode: the DO builds the prompt, plan, and checkpoint, the runner runs the agent loop and returns `WorkBriefResult`/`ReviewBriefResult`. There is no workspace or tool RPC protocol between them.
- The in-process equivalent (Node host) is `src/durable/local-brief.ts`. Never import it from `src/cloudflare/`; the Worker must not bundle `src/durable/agent.ts` callers or `src/git.ts`.
- The runner does not re-implement post-agent Git policy: when a work conversation finishes it builds a `RepoWorkspace` (`src/durable/repo-workspace.ts`) and calls `collectWorkResult` (`src/jobs/work-artifact.ts`), the same sequence the Node host runs. Await that call inside `executeWorkBrief`'s `try`; the `finally` deletes the brief checkout.

## Runner

Trusted Node service, `npm run runner` or `node dist/runner/main.js`.

Required:
- `PIG_RUNNER_URL` (the Worker's base URL; also used for the model proxy)
- No repository list: the runner asks the Worker (`GET /api/runner/repos`) which repositories the instance serves, then keeps one socket per repository and re-reads the list while it runs (`PIG_REPOS` on the Worker is the only claim)
- `PIG_RUNNER_TOKEN` (must equal the Worker secret)
- `PIG_RUNNER_WORKSPACE_ROOT` (persistent volume or host dir; default `./data/runner`)
- Optional `PIG_RUNNER_MAX_BRIEFS` (default `4`) to cap concurrent microVMs/briefs on the host
- Optional `PIG_RUNNER_SANDBOX=apple-container` + `PIG_RUNNER_SANDBOX_IMAGE=pig-runner:latest` for per-brief microVM sandboxing (offline `--network none` `:ro` microVM for review `bash`; ephemeral `:rw` microVM for work `bash` keeping default container networking for build/install tools with zero secrets; host file tools strictly checkout-bounded via `isPathInsideCheckout`)

Runner checkout key = **the brief id** (`<repoDigest>-<jobId>:a<attempt>`, `briefIdFor`), sanitized into a directory under `PIG_RUNNER_WORKSPACE_ROOT`. The repository is part of the key because one runner serves several repositories whose task ids count up independently; `repoDigest` (truncated SHA-256 of the canonical name) also names the bare mirror at `_mirrors/<repoDigest>.git`. The checkout is per brief, removed when the brief settles, and rebuilt from the mirror on every attempt.

Runner security:
- path validation inside the checkout (`isSafeRepositoryPath` + prefix check)
- sanitized shell env from `buildShellEnvironment`; no `PIG_*`, `GITHUB_*`, `GH_*`, model keys, App keys
- receives short-lived GitHub installation tokens inside the brief; never model/App/admin secrets
- executes arbitrary bash in per-job checkouts; treat it as a trusted execution host behind HTTPS
- persistent workspace volume; every brief gets its own checkout, removed when it settles

## Worker

- `GET /healthz` is static; does not query DOs.
- `POST /api/github/webhooks`: WebCrypto HMAC from raw ArrayBuffer; parse; extract `repository.full_name`; `REPOS.idFromName(repo)`; `stub.fetch("/admit")`.
- Admin requires `PIG_ADMIN_TOKEN`; because state is per repo, both list and detail require `?repo=owner/name`. Detail: `/api/jobs/<id>?repo=...`.
- No global admin listing.

## Wrangler / secrets

`wrangler.jsonc`:
- `main: src/cloudflare/worker.ts`
- `nodejs_compat`
- `REPOS` DO binding + `new_sqlite_classes`
- vars `PIG_APP_SLUG`, `PIG_TABLE_PREFIX`

Secrets:
`PIG_GITHUB_APP_ID`, `PIG_GITHUB_PRIVATE_KEY`, `PIG_WEBHOOK_SECRET`, optional `PIG_ADMIN_TOKEN`, `PIG_RUNNER_TOKEN`, provider keys (`ANTHROPIC_API_KEY`, etc.). `PIG_MODEL`/`PIG_THINKING` can be vars/secrets, and `PIG_MODEL_GATEWAY` declares an OpenAI-compatible endpoint (`parseModelGateway` in `src/durable/model-gateway.ts`, registered as provider `gateway`); it is read from the binding, not copied into `process.env`.

Local: `.dev.vars` (ignored); `npm run cf:dev`. Full-mode local test: run the runner with `PIG_RUNNER_URL=http://127.0.0.1:8787` and set the same `PIG_RUNNER_TOKEN` in `.dev.vars`.

## Gotchas

- `wrangler deploy --dry-run` is the fastest bundle check. Confirm no `prepareRepository`, `child_process`, `NodeExecutionEnv`, or local workspace in the bundle.
- Worker bundle may include `pi-ai` and remote coding modules even in orchestration mode; the orchestration path must not execute them.
- `process.env` is populated for modern compatibility dates; explicit copying is defensive.
- Admin detail requires `repo`; a job ID alone is ambiguous across DOs.
- DO alarms: one alarm per object; serialize writes; `onWake` may fire during init.
- `ctx.abort` on harness failure; next event reopens storage and recovers.
- Runner down → work/review fail with a progress comment; control still works.
- Runner cleanup may 404 if the checkout never existed; treat as best-effort.
- Runner path traversal must be rejected; keep tests.
- Do not add a second writer to DO SQLite.
