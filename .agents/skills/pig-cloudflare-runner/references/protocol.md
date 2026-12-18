# Runner protocol

The runner dials the Worker; the Worker never dials the runner. There is no
listening port, so there is no `/healthz`, no inbound route, and no HTTP poll
loop.

Auth on every request: `Authorization: Bearer $PIG_RUNNER_TOKEN`.

## Connect

`GET /api/runner/connect?repo=owner/name` with a WebSocket upgrade. The Worker
routes the socket to that repository's Durable Object, which keeps one
Hibernating WebSocket per repository (`ctx.acceptWebSocket(server, ["runner"])`,
plus `setWebSocketAutoResponse("ping", "pong")` so an idle DO costs nothing).

## Calls pushed to the runner

The DO pushes JSON frames:

```json
{ "type": "call", "call": { "id": "<callId>", "operation": "run-brief", "args": { } } }
```

Two operations exist:

| Operation | `args` | Result |
|---|---|---|
| `run-brief` | a `WorkBriefRequest` or `ReviewBriefRequest` (`src/durable/runner-brief.ts`) | the matching `*BriefResult` |
| `cancel-brief` | `{ "briefId": "<repoDigest>-<jobId>:a<attempt>" }` | `{ "cancelled": boolean }` |

Any other operation is rejected; the runner reports the error instead of
executing it.

## Complete

`POST /api/runner/complete` with `{ repo, callId, result, error }`. The Worker
routes by `repo` to the repository's Durable Object, which settles the waiting
brief. The runner retries only this report, for as long as the attempt is still
willing to wait: the work already happened, so a lost report must never re-run it.

## Brief ids

A brief id is `<repoDigest>-<taskId>:a<attempt>` (`briefIdFor` in
`src/jobs/brief.ts`), where `repoDigest` is the first 32 hex characters of
SHA-256 over the canonical repository name (`repoKey`, so the name lowercased).
The repository is part of the key because one runner serves several
repositories while a task id only counts up inside one repository's Durable
Object: without it, two repositories would share an in-flight entry, a cached
outcome, and a checkout directory. `repoDigest` also names the bare mirror
(`_mirrors/<repoDigest>.git`), and it is a digest rather than the name so that
neither a brief id nor a mirror path carries the repository name or grows past
a filename limit.

## Delivery guarantees

A call is recorded in the Durable Object's queue (`RunnerCallQueueDoc`) before
hand-off, with a `deliveredAt` stamp written before the socket send. A call that
was handed out is never dispatched again; an instance that inherits one drops it
and logs the unknown outcome.

## Model proxy

`POST /api/runner/model-proxy/<provider>/*`, authenticated with the same token.
The Worker injects the real upstream provider or gateway credential and streams
the response back, so the runner holds no model provider keys.
