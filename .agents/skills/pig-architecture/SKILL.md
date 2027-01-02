---
name: pig-architecture
description: Use when changing PiG's overall design, deployment model, job lifecycle, or deciding where durable state, model calls, and coding tools run. Covers the Node host, Cloudflare hosts, orchestration-only vs full mode, and the state/execution split.
---

# PiG architecture

PiG is a GitHub App built on `@earendil-works/pi-durable`. GitHub is the UI: comments become durable jobs that open PRs or post reviews.

Read `ARCHITECTURE.md` for the product contract and `README.md` for operator setup. This skill is the mental model for making changes.

## One engine, two hosts

| | Node host | Cloudflare host |
|---|---|---|
| Ingress | HTTP server | Worker |
| Durable storage | SQLite file, one process | SQLite inside a per-repository Durable Object |
| Scheduling | `pi-durable` timers | DO alarm + `onWake` |
| Full coding jobs | Yes, in-process brief | Yes, only with a remote runner |
| Brief execution | `src/durable/local-brief.ts` | `src/durable/remote-brief.ts` |
| No-runner mode | n/a | `pig.orchestration`: the same job task without a brief runner; work/review become a notice |
| Model calls | In-process `pi-ai` | In the DO (`pi-ai`) |
| Coding tools | `NodeExecutionEnv` in-process | Authenticated remote runner |
| Workspace | `LocalJobWorkspace` | runner checkout (workspace ops unused in brief mode) |
| Deployment | `npm run dev`, Docker | `npm run cf:deploy`, Wrangler |

## Request flow

```
webhook
  -> verify HMAC
  -> plan @pig command
  -> one durable admission commit:
       delivery doc
       command doc
       repository chain doc
       job task
       job doc
  -> 202
  -> per-repository job chain
  -> authorize + load .pig.yml + progress comment + model
  -> for work/review: one brief through the job's `BriefRunner`
       (in-process conversation, or a remote runner brief)
  -> agent conversation owned by the task
  -> GitHub side effects + checkpoints + progress comment
```

Control jobs (`help`, `cancel`, notices) bypass all lanes and concurrency pools. Work jobs serialize on the per-repository `work` lane; review jobs serialize per PR (`review:pr:<number>`) and run concurrently across PRs up to `PIG_MAX_CONCURRENT_REVIEWS` (default `5`). `PIG_ALLOWED_ACTORS` filters actors at planning time, before admission.

## Where to change what

- Command parsing / webhook planning: `src/webhooks/commands.ts`, `src/webhooks/plan.ts`
- Admission, dedupe, lane chains & concurrency pools: `src/durable/admission.ts`, `src/durable/schedule.ts`
- Host-neutral job lifecycle: `src/durable/job-task.ts` (task phases, retries, aborts, finalization, and progress delivery), `src/durable/job-scheduling.ts` / `src/durable/pool-scheduling.ts` / `src/durable/intent-scheduling.ts` (transactional lane chaining, concurrency pool slots/waiters, intent chaining, and `JobDoc`/index commits), and `src/durable/job-preparation.ts` (token lookup, repository authorization, settings/model resolution, and handler context building)
- Model runtime and `PIG_MODEL` resolution: `src/durable/models.ts`; OpenAI-compatible endpoint declaration: `src/durable/model-gateway.ts`
- Coding execution port: `src/jobs/brief.ts`; in-process runner: `src/durable/local-brief.ts`; remote runner: `src/durable/remote-brief.ts`
- Work artifact rules (result parsing, `.pig` stripping, workflow revert, commit message, force policy, stale-head retry): `src/jobs/work-artifact.ts`, run over a `WorkArtifactWorkspace`. A `JobWorkspace` extends that port with checkout lifecycle; the runner's checkout (`src/durable/repo-workspace.ts`) satisfies the same port directly.
- Workspace contract: `src/durable/workspace.ts`
- Node workspace: `src/durable/local-workspace.ts`
- Runner transport and brief contract: `RunnerBriefTransport` in `src/jobs/brief.ts`, `src/durable/runner-brief.ts`, `src/runner/repos.ts`, `src/runner/session.ts`
- One app assembly: `src/durable/runtime.ts` (`createPigRuntime`). A host supplies storage plus one `CodingHost` (`src/durable/coding-host.ts`) — `local` (in-process briefs), `remote` (runner transport), or `none` (orchestration only) — and that value is passed whole into `createJobTask`, so it alone decides the task name (`pig.job`/`pig.orchestration`), the tool extensions, the workspace factory, the brief transport, and the coding notice. There are no separate optional capability flags that could disagree with it. Node: `src/durable/app.ts`; Durable Object: `src/durable/cloudflare-runtime.ts`, which adds the alarm wiring.
- Cloudflare hosts: `src/cloudflare/` (`do-host.ts`, `RepoDurableObject`, `IlinkDurableObject`, `worker.ts`).
- WeChat iLink channel: `src/ilink/` (protocol, messages, signing, outbox, GitHub tools, durable runtime, HTTP/R2 handlers) + `src/ilink/relay/` (stateless cloud relay, AES-128-ECB media crypto, QR login CLI)
- Dispatch API: `src/dispatch/` — planning, capabilities, dispatch keys, expiry (used by `/api/dispatch` and WeChat → GitHub tools)
- GitHub handlers: `src/jobs/handlers/`
- GitHub auth/metadata/config: `src/github/`
- Git safety: `src/git.ts`
- Diff mapping: `src/diff.ts`

## Invariants

- Webhook signatures are checked from the raw body before parsing.
- Admission commits delivery, command, repository chain, task, and job doc atomically before returning `202`.
- Work jobs serialize per repository on the `work` lane; review jobs serialize per PR and run concurrently across PRs up to `PIG_MAX_CONCURRENT_REVIEWS` (default `5`). Control jobs bypass all lanes and pools, and GitHub `@pig cancel` only cancels jobs for the current issue/PR.
- One process or Durable Object owns one `pi-durable` storage. No parallel queue or lease layer.
- Agent jobs have one conversation per attempt, owned by the job task.
- Work and review handlers know exactly one execution path: build a brief, call `context.brief`, then finalize the returned `WorkBriefResult`/`ReviewBriefResult`. Handlers never touch a workspace, Git, or an agent directly; a host difference is a different `BriefRunner`, not a different handler.
- Work/review jobs are anchored to a real GitHub issue or pull request; control jobs are repository-scoped. PiG may create an anchor itself (`anchor: auto`) as a marker-idempotent, checkpointed step. Anchor rules: `ARCHITECTURE.md` §3 "Anchoring".
- The work write target (`new` on an issue, `head` or `patch` on a PR) is explicit in the command. The agent only produces a change set; `branch`, `base`, `force`, and the target PR are PiG's deterministic decision. Force is legal only for PiG-named branches (`new`, `patch`).
- A console-originated command is identified by a dispatch key plus a claimed actor that must be re-verified against GitHub permissions. The console holds no GitHub credential; all GitHub access is PiG's installation token. Reply channel follows the origin: artifacts report on GitHub, informational commands answer in the console.
- Console dispatch is at least once and deduplicated by dispatch key at admission; pending console records are delivery attempts, not a queue. The consumed cursor lives on the worker. Transport (`inbound`/`outbound`) is declared per worker, never negotiated, and outbound is an HTTPS long poll (25–35s), not WebSocket. Details: `ARCHITECTURE.md` §9.
- The operator console is a separate app with its own storage: no shared database with a worker, no writes to job state, no conversation transcripts. Registration is an explicit one-time enrollment token, and capabilities are declared by the worker (name, params schema, scope, dangerous).
- Console assistant output is proposals only. It validates against the worker's declaration and never dispatches; a person confirms, and dangerous capabilities confirm twice.
- Work/review checkpoints: anchor and target/base before the push, pushed commit before PR bookkeeping; review URL after posting.
- Never push to the default branch. Force-push only PiG-named deterministic work branches.
- Workflow edits are reverted unless explicitly allowed.
- One progress comment per job, edited in place. Commands answered in the console post no GitHub comment.
- Cloudflare full mode keeps state in the DO and execution on the runner; the runner must never own durable job state.

## Mode switching

Cloudflare without `PIG_RUNNER_TOKEN` registers the same `createJobTask` under `pig.orchestration` without a `briefRunnerFactory`:
- control works, and natural-language mentions are classified and answered (a model call needs no execution host)
- manual work/review become a notice at admission; an intent that resolves to coding answers with a notice
- automatic reviews are ignored

With `PIG_RUNNER_TOKEN`, it uses `pig.job` and the full handlers; the runner itself reaches the Worker over a WebSocket per repository, so the Worker needs no runner URL. Enabling/disabling the runner changes the active task kind; jobs of the other kind remain in DO storage but are not shown by the active admin view.

## Non-goals in v1

No UI inside PiG itself, no package publishing, no deployment automation, no merge queue, no global cross-repository admin, no multi-writer storage. An operator console may exist outside PiG and must never become a dependency. Cloudflare full mode still needs an execution host (the runner); only state is serverless.
