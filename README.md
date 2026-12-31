# PiG

**Pi-durable In GitHub.** A durable GitHub App that makes pull requests and reviews code with [Pi](https://pi.dev), built on [`@earendil-works/pi-durable`](https://github.com/earendil-works/pi/tree/main/packages/durable).

Comment `@pig` on an issue or pull request. PiG admits a durable task, runs a durable Pi conversation in a throwaway checkout, and reports back on GitHub:

- **Work** — implement an issue and open a PR, or push a fix to the current PR branch.
- **Review** — post a structured review with inline findings on the changed lines.
- **Status / Cancel** — inspect or stop the repository's jobs.

Jobs, conversations, tool calls, checkpoints, and admission records live in `pi-durable` storage. If the process stops mid-run, reopening the same SQLite file resumes the workflow and the agent run from its last durable checkpoint. See [ARCHITECTURE.md](ARCHITECTURE.md) for the product contract.

> `@earendil-works/pi-durable` is experimental and its API changes between releases. PiG pins `1.5.0`; treat upgrades as migrations.

## Requirements

- Node.js 24+ (the Node host and `pi-durable` both require a modern Node)
- Git for the Node host
- A GitHub App with a private key and webhook secret
- Credentials for a model provider that Pi's `pi-ai` supports for work/review
- Optionally, a Cloudflare account and Wrangler for the serverless orchestration host

The app embeds `pi-durable` and `pi-ai`; it does **not** run the `pi` CLI and does **not** use the CLI's `/login` session state. Configure model credentials with provider environment variables.

## Create the GitHub App

GitHub → Settings → Developer settings → GitHub Apps → **New GitHub App**.

| Setting | Value |
| --- | --- |
| Webhook URL | `https://<your-host>/api/github/webhooks` |
| Webhook secret | a long random string; copy it to `PIG_WEBHOOK_SECRET` |
| Homepage URL | anything, e.g. your repository URL |
| Request user authorization | off |
| Install app for | only the repositories you trust PiG with |

**Repository permissions**:

| Permission | Access | Why |
| --- | --- | --- |
| Metadata | Read-only | mandatory |
| Contents | Read and write | clone, branches, commits, pushes |
| Issues | Read and write | progress comments, linking issues |
| Pull requests | Read and write | PRs, reviews, inline comments |
| Workflows | No access (default) | optional; see the workflow guard |

**Subscribe to events**:

- Issue comment
- Pull request
- Pull request review comment

After creating the app:

1. Note the **App ID** → `PIG_GITHUB_APP_ID`.
2. Generate and download a **private key** → `PIG_GITHUB_PRIVATE_KEY_PATH` (or inline `PIG_GITHUB_PRIVATE_KEY`).
3. Note the app slug from `https://github.com/apps/<slug>` → `PIG_APP_SLUG` (default `pig`).
4. Install the app on your repositories.

PiG never pushes to the default branch. It needs Contents write for feature branches and commits. If you want PiG to change CI workflows, grant the Workflows permission **and** set `work.allow_workflow_changes: true`; otherwise its workflow edits are reverted before commit.

## Configure

```bash
cp .env.example .env
```

Required:

| Variable | Meaning |
| --- | --- |
| `PIG_GITHUB_APP_ID` | GitHub App ID |
| `PIG_GITHUB_PRIVATE_KEY_PATH` | path to the `.pem` key, or use inline `PIG_GITHUB_PRIVATE_KEY` |
| `PIG_WEBHOOK_SECRET` | the App's webhook secret |

Common:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PIG_APP_SLUG` | `pig` | app slug; used for `@pig` mentions and bot self-detection |
| `PIG_PORT` | `8787` | webhook/HTTP port |
| `PIG_DATABASE_PATH` | `./data/pig.sqlite` | durable `pi-durable` storage (tasks, conversations, docs) |
| `PIG_WORKSPACE_ROOT` | `./data/workspaces` | throwaway checkouts |
| `PIG_TABLE_PREFIX` | `pig_` | SQLite table prefix; keep it stable once data exists |
| `PIG_MODEL` | first available model | `provider/modelId`, a bare/fuzzy model id or name, or either with `:thinking` |
| `PIG_MODEL_GATEWAY` | unset | JSON declaring an OpenAI-compatible endpoint and its models (see below) |
| `PIG_THINKING` | model default / suffix | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `PIG_JOB_TIMEOUT_MINUTES` | `30` | hard cap for one agent run |
| `PIG_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `PIG_ADMIN_TOKEN` | unset | enables authenticated job inspection and dispatch endpoints |
| `PIG_ALLOWED_ACTORS` | unset | comma-separated GitHub logins PiG will act for; everyone else is ignored before admission |
| `PIG_REPOS` | unset | comma-separated repositories this instance serves; anything else is ignored, so two instances cannot work the same repository |
| `PIG_CONSOLE_URL` | unset | operator console base URL for an outbound session |
| `PIG_CONSOLE_WORKER_ID` | unset | this instance's worker id in the console |
| `PIG_CONSOLE_SESSION_TOKEN` | unset | console-issued token for polling commands |
| `PIG_CONSOLE_REPOS` | unset | comma-separated repositories this instance reports to the console |

Model credentials are read by `pi-ai` from the process environment. Typical keys are `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, and provider-specific Amazon Bedrock or Vertex AI variables. See [Pi's provider documentation](https://github.com/earendil-works/pi/blob/main/packages/ai/README.md#environment-variables).

`PIG_MODEL` accepts a provider-qualified reference (`anthropic/claude-sonnet-4-5`), a bare or fuzzy model id/name, and an optional `:thinking` suffix (`sonnet:high`). Without a configured model, PiG uses the first model whose provider has credentials. Repository `.pig.yml` overrides `PIG_MODEL` per repository.

### Model gateway

`PIG_MODEL_GATEWAY` points PiG at an OpenAI-compatible endpoint — a local runtime, a self-hosted inference server, or a routing proxy — without waiting for that service to appear in Pi's catalog:

```bash
export PIG_MODEL_GATEWAY='{
  "baseUrl": "http://127.0.0.1:6712/v1",
  "apiKey": "sk-gateway",
  "models": [
    "deepseek/deepseek-flash",
    { "id": "ark/deepseek-v4.1-flash", "alias": "deepseek/deepseek-flash" },
    { "id": "local/qwen", "alias": "deepseek/deepseek-flash", "contextWindow": 32768 }
  ]
}'
export PIG_MODEL=gateway/ark/deepseek-v4.1-flash
```

The gateway registers as provider `gateway`, so each model is selectable as `gateway/<model id>`. A model entry is a bare id string or an object whose `id` is the name the endpoint serves.

`alias` names a `<provider>/<model>` entry in Pi's catalog whose specification this model inherits: name, reasoning support, thinking levels, input modalities, cost, context window, and output limit. Use it for a model the endpoint reports under a different name than Pi knows it by. Explicit entry fields (`name`, `reasoning`, `input`, `cost`, `contextWindow`, `maxTokens`, `compat`, `thinkingLevelMap`) win over the alias, and both win over the fallbacks (128k context, 16k output, no cost, text-only, no reasoning).

Only a catalog entry that speaks OpenAI chat completions contributes request-level details (`compat` and `thinkingLevelMap`); an alias to an Anthropic, Google, or Bedrock catalog entry contributes its metadata but never its wire protocol, because the request leaves as OpenAI chat completions. That is why a reasoning model behind the endpoint needs `reasoning: true` (or explicit `compat`/`thinkingLevelMap`) or an alias to a model Pi knows.

The declared list is authoritative: PiG never asks the endpoint for its model list, so a model missing from `models` is not selectable. A malformed declaration fails startup with the offending field. The `apiKey` stays in the process that calls models; it never reaches agent shells or the runner.

On the Cloudflare host the endpoint must be reachable from Cloudflare, so a tailnet-only gateway is not enough — publish it over HTTPS first. Use a local gitignored `.model-gateway.json` with `npm run cf:gateway` (`scripts/deploy-model-gateway.sh`):

```bash
cp .model-gateway.example.json .model-gateway.json
# Edit .model-gateway.json with your baseUrl, apiKey, and models
npm run cf:gateway -- --dry-run    # validate only, touch nothing
npm run cf:gateway                 # hydrate aliases, update secret + PIG_MODEL, and deploy
```

It probes `GET <base>/models` and the declared ids, hydrates `alias` metadata so catalog-free Cloudflare Workers receive full model metadata and OpenAI `compat`/`thinkingLevelMap` settings, validates the declaration with PiG's own parser, uploads `PIG_MODEL_GATEWAY` as a secret, updates `PIG_MODEL` in `wrangler.jsonc`, and deploys. Useful flags: `--file PATH` for an alternate config file; `--secret-only` to update `PIG_MODEL_GATEWAY` without redeploying when `PIG_MODEL` is unchanged; `--no-probe` for gateways without a `/models` endpoint; `--rollback` to restore a direct provider model. The older `PIG_MODEL_GATEWAY_BASE_URL` / `PIG_MODEL_GATEWAY_API_KEY` / `PIG_MODEL_GATEWAY_MODELS` env-var flow also still works.

> **One process owns one storage file.** `pi-durable` has no cross-process locking. Run one PiG instance per `PIG_DATABASE_PATH`; put it behind a supervisor or container restart policy. Do not share the SQLite file over a network filesystem.

## Run locally

Terminal 1:

```bash
npm ci
npm run dev
```

The server listens on `http://localhost:8787`.

Terminal 2 — GitHub must reach the App's webhook URL, so use a public HTTPS tunnel while developing:

```bash
cloudflared tunnel --url http://localhost:8787
# or: ngrok http 8787
```

Set the GitHub App's Webhook URL to the tunnel URL plus `/api/github/webhooks`. GitHub sends a `ping` on save; PiG answers `202`.

`gh webhook forward` targets repository webhooks, not App-level webhooks, so it does not replace the App webhook URL for this app.

Install the App on a test repository and try:

```text
@pig add tests for the parser edge cases
@pig review
@pig help
```

## Deploy

The included Dockerfile builds the app with its embedded `pi-durable` runtime, runs as a non-root user, and needs only Git and CA certificates at runtime.

```bash
cp .env.example .env
# Set PIG_GITHUB_PRIVATE_KEY_PATH inside .env, then mount the key into the container:
docker compose up --build -d
```

`compose.yaml` maps port `8787` and persists `/data` in a named volume. For the private key, either:

- mount the `.pem` and set `PIG_GITHUB_PRIVATE_KEY_PATH=/run/secrets/pig.pem`, or
- put the full key in `PIG_GITHUB_PRIVATE_KEY` with `\n` escapes.

Put the service behind HTTPS, then point the GitHub App webhook at the public URL. Because one process owns the storage, run exactly one replica per database.

The SQLite database and workspace directory live under `/data`. Workspaces are cleaned up after terminal jobs; the database is the durable state. Back it up with its WAL files while the process is stopped, or use a SQLite-consistent snapshot.

## Serverless Cloudflare host (experimental)

PiG also ships a Cloudflare Worker + Durable Object host. It follows the model from [Pi Durable on Cloudflare](https://earendil.com/posts/pi-durable-on-cloudflare/): the Worker receives webhooks, and one Durable Object per repository owns the `pi-durable` SQLite state, the job tasks, and the alarm that wakes the object for retries and in-flight work. No always-on server is required.

It has two modes:

- **Orchestration only** — without a coding runner, control jobs work and a natural-language mention is still classified and answered by a model, because a model call is one HTTPS request. Manual work/review commands become a control notice and automatic reviews are ignored.
- **Full** — with a coding runner configured, work and review also run. The Durable Object owns state, orchestration, model calls, and GitHub output; a separate trusted Node **runner** executes the checkout, files, shell, and Git. This is the state/execution split from Pi Durable.

### Custom domain

The default deployment answers on `https://<worker>.<account-subdomain>.workers.dev`. To serve it from your own zone instead, either add a Custom Domain to `wrangler.jsonc` (it creates the DNS record and certificate for you):

```jsonc
"routes": [{ "pattern": "pig.example.com", "custom_domain": true }],
```

or attach it to the deployed Worker without touching the repository:

```bash
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/workers/domains" \
  -H "authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "content-type: application/json" \
  -d '{"environment":"production","hostname":"pig.example.com","service":"pig","zone_id":"<zone>"}'
```

Then set the App's webhook URL to `https://pig.example.com/api/github/webhooks`. The `workers.dev` hostname keeps working, so you can switch the App over and back without downtime.

### Private key format

GitHub issues App private keys as **PKCS#1** (`-----BEGIN RSA PRIVATE KEY-----`). The Workers runtime signs with WebCrypto, which only accepts **PKCS#8**. PiG converts the key at startup, so the downloaded `.pem` can be used as-is on every host; no `openssl pkcs8` step is needed. If you would rather convert it yourself:

```bash
openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt -in github-app.pem -out github-app-pkcs8.pem
```

### Full mode setup

A runner is a trusted execution host with Git, a persistent workspace volume, and outbound access to GitHub and your Worker. It opens no port and needs no tunnel: it connects to PiG over one WebSocket per repository, executes a pushed brief, and posts the result back. Nothing can connect to the machine, so there is no endpoint to scan or brute-force.

```bash
PIG_RUNNER_URL=https://pig.example.com \
PIG_RUNNER_TOKEN="a-long-random-token" \
PIG_RUNNER_WORKSPACE_ROOT="./data/runner" \
npm run runner
```

Or from the built image:

```bash
docker run -d --name pig-runner \
  -e PIG_RUNNER_URL=https://pig.example.com \
  -e PIG_RUNNER_TOKEN="a-long-random-token" \
  -e PIG_RUNNER_WORKSPACE_ROOT=/data/runner \
  -v pig-runner:/data/runner \
  pig-github-app node dist/runner/main.js
```

The runner carries no repository list: it asks the Worker (`GET /api/runner/repos`) which repositories this instance serves — `PIG_REPOS` when the instance claims repositories, otherwise whatever its App installation can reach — and re-reads that answer every minute, so installing PiG on another repository needs no runner change (it becomes visible within about two minutes). The Worker must expose the same `PIG_RUNNER_TOKEN` secret, and only that secret decides whether the Cloudflare host runs in full mode or orchestration-only mode. Run one runner per instance: a second runner on the same repository would take its WebSocket over.

On macOS the runner can live under launchd, so it starts at login and restarts after a crash. Keep the token in a `600` environment file rather than in the plist:

```sh
# ~/pig-runner/runner.env   (chmod 600)
export PATH="$HOME/.nvm/versions/node/v24.22.0/bin:/opt/homebrew/bin:/usr/bin:/bin"
export PIG_RUNNER_URL=https://pig.example.com
export PIG_RUNNER_WORKSPACE_ROOT="$HOME/pig-runner/workspaces"
export PIG_RUNNER_TOKEN=<same value as the Worker secret>
```

```sh
# ~/pig-runner/run.sh   (chmod 700)
#!/bin/sh
set -eu
. "$HOME/pig-runner/runner.env"
mkdir -p "$PIG_RUNNER_WORKSPACE_ROOT"
cd "$HOME/pig-runner/app" && exec node src/runner/main.ts
```

The LaunchAgent runs `run.sh` with `RunAtLoad`, plus `KeepAlive → SuccessfulExit → false`, so a crash restarts it while a deliberate stop does not:

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.pig-runner.plist
launchctl print gui/$(id -u)/com.example.pig-runner | grep state
```

Whichever transport you pick, keep its token secret. The runner executes arbitrary work jobs inside per-job checkouts, so treat it as a trusted execution host and isolate it from unrelated secrets and data.

Configure the Worker:

```bash
npm run cf:dry-run                 # bundle without deploying
npx wrangler secret put PIG_GITHUB_APP_ID
npx wrangler secret put PIG_GITHUB_PRIVATE_KEY   # paste the PEM, newlines escaped or raw
npx wrangler secret put PIG_WEBHOOK_SECRET
npx wrangler secret put PIG_ADMIN_TOKEN          # optional
npx wrangler secret put PIG_RUNNER_TOKEN         # same value as the runner
npx wrangler secret put ANTHROPIC_API_KEY        # or another provider key
# Optional: set PIG_MODEL / PIG_THINKING as Worker variables or secrets,
# or PIG_MODEL_GATEWAY to route models through an OpenAI-compatible endpoint.
npm run cf:deploy
```

Point the GitHub App webhook at `https://<worker-host>/api/github/webhooks`. Worker vars live in `wrangler.jsonc` (`PIG_APP_SLUG`, `PIG_TABLE_PREFIX`, `PIG_ALLOWED_ACTORS`, `PIG_MODEL`); keep the prefix stable. **A deploy deletes every var that is not in that block**, so keep it complete — `scripts/deploy-model-gateway.sh` refuses to deploy when one of them is missing. Secrets are never deleted by a deploy.

For local Worker development, put the same values in `.dev.vars` (ignored by Git), then run `npm run cf:dev`. For a local full-mode test, run the runner with `PIG_RUNNER_URL=http://127.0.0.1:8787` and set `PIG_RUNNER_TOKEN` in `.dev.vars`.

The Durable Object copies common provider keys from Worker secrets into the isolate before creating models. Add more provider secrets to the copy list in `src/cloudflare/repo-do.ts` if your provider is not covered.

Admin routes require `PIG_ADMIN_TOKEN` and a repository, because state is partitioned per repository:

```text
GET /api/jobs?repo=owner/name&limit=20
GET /api/jobs/<id>?repo=owner/name
GET /api/jobs?repo=owner/name&dispatchKey=<key>
```

`repo` is required even for the dispatch-key lookup: the Worker cannot find the Durable Object that holds the record without it.

A Worker without `PIG_RUNNER_TOKEN` runs as an orchestration host: control commands work and a natural-language mention is classified and answered by a model, while a work or review command becomes a notice job that explains it needs a coding execution backend. Such a downgraded command stays resolvable by its dispatch key.

Limitations:

- Full mode needs the separate runner. Without it, work and review are notices, not jobs.
- The runner is an execution host, even if it is on-demand or idle most of the time. It is not a second source of durable state; the Durable Object owns state.
- Admin listing is per repository, not global.
- Cloudflare is still a hosted service; the host is serverless and hibernates, not “no cloud at all.”
- One repository is one Durable Object and one storage owner. Do not point two processes at the same DO storage.
- Enabling or disabling the runner changes the active task kind. Jobs from the other mode remain in storage but are not shown by the active admin view.

The Node host below remains the simplest full-featured single-process deployment.

## Commands

`@pig` mentions never render as a blue GitHub mention, and that is normal: the account is `pig[bot]`, and GitHub's markdown accepts neither `@pig` (no such user) nor `@pig[bot]` (brackets break the token). PiG parses the text itself, so `@pig`, `@pig[bot]`, and `/pig` all work the same way. Every other comment-driven bot behaves identically.

| Command | Behavior |
| --- | --- |
| `@pig <anything>` | Natural language. The job decides whether you asked for a change, a review, a cancellation, help, or just an answer. |
| `@pig fix <instructions>` | Same, explicit. |
| `@pig review [focus]` | Review the current PR. |
| `@pig cancel` | Cancel queued/waiting/sleeping/running jobs for the current issue or PR. |
| `@pig help` | Usage reminder. |

A review's turn budget grows with the change (40 turns plus one per changed file, capped at 160), because a reviewer with no shell spends a turn on every file it reads. A review that still runs out names the file count and asks for a narrower `focus`.

`/pig` works as an alias. Explicit words (`fix`, `review`, `cancel`, `help`) skip the classification entirely.

Classification happens inside the job, after admission: the comment is admitted once, then a model turns the text into work, review, cancel, help, or a plain reply, and the answer is stored on the job. So "what's the status?" gets an answer, "looks good to me" gets a thank-you, and neither opens a pull request. Classification needs a model, not an execution host: a model call is one HTTPS request. A Worker with `PIG_MODEL` and a provider key classifies and answers mentions even without a runner; only the resulting code change or review needs one.

Automatic review runs on PR open, reopen, synchronize, and ready-for-review. It is deduplicated per head SHA, skips drafts, and never reviews PiG's own PRs.

## Repository configuration

Add `.pig.yml` on the default branch:

```yaml
version: 1

agent:
  model: anthropic/claude-sonnet-4-5
  thinking: high
  timeout_minutes: 30

review:
  auto: true
  skip_drafts: true
  request_changes_on: blocker   # blocker | any | never
  allow_approve: false
  max_findings: 30

work:
  branch_prefix: pig/
  allow_workflow_changes: false

permissions:
  allow: []                     # extra GitHub logins besides repo writers
```

`.pig.yml` supports block mappings, single-line scalars, and block or inline lists rather than flow mappings (`{a: b}`), multi-line scalars (plain or block), anchors, aliases, or merge keys. Behavior details, defaults, and edge cases are specified in [ARCHITECTURE.md](ARCHITECTURE.md).

## How durability works

PiG has one durable model, supplied by `pi-durable`:

- **Admission** — a webhook delivery and its command are committed in one SQLite transaction. A replayed delivery is a duplicate; a repeated command key reuses the same task.
- **Task per command** — work, review, and control commands are durable `pig.job` tasks. Each task owns a phase state, retry budget, and app state.
- **Conversation per attempt** — a work or review agent runs as its own `pi-durable` conversation owned by the job task. Every turn, model request, and tool call is checkpointed before it is shown. A crash resumes the run instead of restarting the agent.
- **Lanes & bounded concurrency** — `work` jobs serialize per repository on the `work` lane; `review` jobs serialize per PR while running concurrently across PRs up to `PIG_MAX_CONCURRENT_REVIEWS` (default `5`). Control jobs bypass all lanes and pools.
- **Checkpoints** — pushed commits and posted review URLs are recorded in durable state before dependent side effects, so retries resume rather than duplicate.
- **Retries** — transient failures end a phase `sleeping` with backoff; the task resumes at its checkpoint. A crash loop is bounded by `pi-durable`'s restart limit.
- **Cancellation** — `@pig cancel` on an issue or PR aborts live tasks for that issue/PR only (console `pig.cancel` cancels the whole repository unless an anchor is given). Aborting a task cascades to its owned agent conversation, releases any held concurrency slot, and runs the job's abort handler.
- **Progress comments** — one comment per job, edited in place. Automatic reviews stay silent unless they post a review.
- **Graceful shutdown** — closing the harness signals running phases. A phase that has not reached a terminal state remains durable and resumes when the process reopens the storage.
- **Serverless wakeups** — the Cloudflare host maps `harness.wake()` and stored task deadlines to the Durable Object alarm, so hibernate/wake replaces a resident timer.

## Operations

- `GET /healthz` — liveness, uptime, and active job count.
- `GET /api/jobs?repo=owner/name&limit=20` — requires `Authorization: Bearer $PIG_ADMIN_TOKEN`.
- `GET /api/jobs/:id` — job summary, request, events, progress comment id, and the console reply, if any; same auth.
- `GET /api/jobs?dispatchKey=<key>` — the job a console dispatch key created, for resolving an unknown outcome.
- `GET /api/capabilities` — the commands PiG accepts from an operator console.
- `POST /api/dispatch` — submit a console command. Requires the admin token.
- Logs go to stdout/stderr. `pi-durable` reports are logged with their task kind and error.
- Back up `PIG_DATABASE_PATH` (and its WAL) under `/data`. `PIG_TABLE_PREFIX` must stay unchanged.
- To rotate the App key or webhook secret: update the environment, restart, and update GitHub App settings.

## Console dispatch

PiG can also accept commands from an operator console. This is additive: GitHub comments keep working the same way, and nothing depends on a console existing. Every dispatch is an authenticated `POST /api/dispatch` with a stable key:

```bash
curl -sS -X POST "http://127.0.0.1:8080/api/dispatch" \
  -H "authorization: Bearer $PIG_ADMIN_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "capability": "pig.work",
    "dispatchKey": "console-2026-03-22-1",
    "actor": "your-github-login",
    "params": { "repo": "owner/name", "instructions": "Add a regression test for the parser" }
  }'
```

- `actor` is a claim. PiG verifies that login's repository permission with its own installation token, so the console never needs a GitHub credential.
- Repeat the same `dispatchKey` to retry safely: it resolves to the same job. Use `GET /api/jobs?dispatchKey=<key>` when you never saw the response.
- `pig.work` without an `anchor` makes PiG create an issue first, then a branch and pull request for it.
- With an `anchor` and `anchorType`, `target` selects where the change lands: `new` (branch from the default branch), `head` (the pull request's own branch), or `patch` (a PiG-owned branch above the pull request head, opened as a draft pull request; the only target that works for a fork).
- `pig.status` and `pig.cancel` are answered on the job record instead of GitHub. Read the answer from `GET /api/jobs/:id` in the `reply` field.

## Verify a deployment

Two commands answer "will the bot work on this repository?" before you rely on GitHub to deliver anything.

```bash
npm run doctor -- owner/name
```

`doctor` also compares `PIG_APP_SLUG` with the app's real slug, because a mismatch silently breaks mentions and bot self-detection.

`doctor` checks the App credentials, the declared and *granted* installation permissions (the usual failure is a missing `issues: write` or `pull_requests: write`), whether PiG is installed on that repository, that the repository is readable, whether `.pig.yml` exists, and that a model and webhook secret are configured. It exits non-zero on any failure.

```bash
npm run smoke -- owner/name 7            # posts a signed @pig help delivery
npm run smoke -- owner/name 7 --work     # posts @pig fix and opens a pull request
npm run smoke -- owner/name 7 --review   # posts @pig review on pull request 7
```

`smoke` starts the server in-process and posts a **signed** `issue_comment` delivery to `/api/github/webhooks` — the same shape GitHub sends — then waits for the job. That exercises signature verification, planning, admission, authorization, the job task, and GitHub output without waiting for a real webhook delivery. Use the number of an existing issue or pull request; `--actor=<login>` defaults to the installation account.

Inside the container image only the compiled output exists, so use the built entry points:

```bash
docker compose run --rm pig node dist/doctor-cli.js owner/name
docker compose run --rm pig node dist/smoke-cli.js owner/name 7
```

## WeChat iLink channel

PiG shares one Cloudflare Worker and `pi-durable` runtime between GitHub (`RepoDurableObject`) and personal 1-on-1 WeChat chat (`IlinkDurableObject`) via Tencent's official iLink Bot API (`ilinkai.weixin.qq.com`).

A thin stateless cloud relay handles the single `getupdates` long poll (and optional AES-128-ECB media decryption to R2), while all credentials, cursors, conversation memory, and chunked delivery checkpoints live in `IlinkDurableObject` SQLite.

1. Set the shared secret on the Worker and deploy (it automatically inherits `PIG_MODEL`, `PIG_MODEL_GATEWAY`, and `PIG_ALLOWED_ACTORS` from `wrangler.jsonc`):

```bash
npx wrangler secret put PIG_ILINK_SECRET
# Optional: only set PIG_ILINK_RELAY_URL if you want the DO to push replies directly over HTTPS.
# Leave it unset for zero-port outbound mode (the relay polls the Worker, just like the outbound runner).
npm run cf:deploy
```

2. Bind your personal WeChat once via QR login (stores credentials directly in `IlinkDurableObject`):

```bash
PIG_ILINK_WORKER_URL=https://pig.example.com \
PIG_ILINK_SECRET=<shared-secret> \
npm run ilink:login
```

3. Run the stateless cloud relay (no inbound port or TLS cert needed in outbound mode):

```bash
PIG_ILINK_WORKER_URL=https://pig.example.com \
PIG_ILINK_SECRET=<shared-secret> \
npm run ilink:relay
```

- Only the WeChat account that scanned the QR code can chat by default (`PIG_ILINK_ALLOW_USERS` can override with comma-separated user IDs or `*`).
- Send `/new` in WeChat to reset conversation context, or `/help` for usage.
- When `PIG_ALLOWED_ACTORS` has a single GitHub login (or `PIG_ILINK_GITHUB_ACTOR` is set), the WeChat assistant can inspect GitHub jobs and dispatch `pig.work` / `pig.review` / `pig.cancel` straight into `RepoDurableObject`.
- When `DEEPSEEK_API_KEY` is set as a Worker secret (`npx wrangler secret put DEEPSEEK_API_KEY`), the WeChat assistant automatically gets `web_search` and `web_fetch` tools calling DeepSeek's official `/v1/tools/search` and `/v1/tools/fetch` endpoints.
- `ILINK_MEDIA` (R2 bucket) + `PIG_ILINK_MEDIA_PUBLIC_URL` bridge decrypted WeChat images/files/voice through Cloudflare R2 with unguessable 128-bit object keys, and attach inline `ImageContent` automatically for vision-capable models.
- Inspect status and recent turns with `GET /api/ilink/default/turns` using `Authorization: Bearer $PIG_ADMIN_TOKEN`.
- If the iLink session expires (`errcode: -14`), the relay marks the account `expired` and pauses; re-run `npm run ilink:login` to resume without restarting the relay.

## Security

PiG is an automation tool, not a sandbox boundary.

- Repository content, issues, PR bodies, and review comments are untrusted input. Prompt injection is possible. The agent is instructed to treat repo text as data, but that is not a guarantee.
- Work jobs give the agent file access and a shell so it can run tests and inspect a project. The shell receives a minimal environment: no `PIG_*`, `GITHUB_*`, `GH_*`, model keys, package registry tokens, or other host secrets. The agent can still read files the PiG process can read, including dotfiles and provider config on disk.
- Review jobs have no shell: they can read files and write only `.pig/review.json`.
- Model provider credentials stay in the PiG process for `pi-ai`; they are not placed in the agent's shell environment.
- The GitHub App private key, webhook secret, admin token, and installation token are not placed in the agent's shell environment. Git uses a short-lived askpass file around host operations, with hooks and credential helpers disabled and the local Git config reset after the agent exits.
- Run the Node host in a container or dedicated host, as a non-root user, with only the data volume mounted. Restrict egress if your threat model requires it.
- The Cloudflare host stores the App key and webhook secret as Worker secrets and verifies webhooks with WebCrypto. In orchestration mode the Durable Object has no shell or coding tools; in full mode the agent tools run only on the authenticated runner, while the Durable Object keeps state and model access.
- Keep App permissions minimal and install PiG only on trusted repositories.
- PiG never pushes to the default branch, never force-pushes an existing PR branch, and reverts workflow-file edits unless explicitly allowed.

## Development

```bash
npm ci
npm run check         # typecheck + Cloudflare typecheck + tests
npm run build         # compile the Node host to dist/
npm run dev           # run the Node host with Node type stripping
npm run cf:typecheck  # typecheck the Worker/Durable Object host
npm run cf:dry-run    # bundle the Worker without deploying
npm run runner        # run the trusted remote coding runner
```

Layout:

```
src/
  durable/      pi-durable app: Harness, the job task (pig.job; pig.orchestration without a coding host), admission, docs, models, brief runners (local/remote)
  cloudflare/   Worker + per-repository Durable Object host, alarms, WebCrypto webhook verification
  runner/       trusted remote coding runner for Cloudflare full mode
  jobs/         GitHub job handlers (work, review, control), the brief port, and contracts
  github/       App auth, repository metadata, .pig.yml loading
  webhooks/     signature verification, command parsing, webhook planning, repository extraction
  diff.ts       unified diff indexing and inline-line validation
  server.ts     HTTP/webhook/admin server
test/           node:test coverage, including MemoryStorage + faux-provider integration tests
```

Tests use `node --test` with Node's TypeScript type stripping. Import source files with explicit `.ts` extensions; `rewriteRelativeImportExtensions` converts them on build. Durable tests use `MemoryStorage`, faux providers, and local bare Git repositories, so they need no GitHub or model credentials.

## License

MIT
