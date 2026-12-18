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

## Connect

`GET /api/runner/connect?repo=<owner/name>` upgrades to a WebSocket, authenticated
with `PIG_RUNNER_TOKEN`. The Worker routes it to that repository's Durable
Object, which pushes pending briefs over it.

## Served repositories

`GET /api/runner/repos`, authenticated with the same token, answers
`{ repos: ["<owner/name>", ...], source: "claim" | "installations", complete: boolean }`.
The runner keeps no repository list of its own: a Worker cannot dial a runner, and
a runner cannot serve a repository it cannot name, so the list has to come from the
side that owns the claim. `source: "claim"` means the instance declared `PIG_REPOS`;
`"installations"` means it enumerated the repositories its App installation can
reach (cached for a minute). `complete: false` means at least one installation could
not be listed, so the set may be short.

A runner re-reads this every minute, attaching sockets for new repositories and
closing sockets for ones that disappeared. It only ever *adds* on an incomplete
answer, because a repository dropped by one GitHub hiccup would churn its socket
and delay work the Durable Object is still holding; a failed read keeps the last
known set for the same reason. A repository installed on the App becomes visible
within about two minutes; a job for it waits instead of failing.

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

## One runner per instance

A Durable Object keeps one runner socket per repository and closes an older one
as `superseded`. A second runner serving the same repository therefore takes it
over rather than sharing it, and the two would trade the socket forever. A
superseded runner backs off exponentially to five minutes instead of contesting
it, but the supported shape is one runner per instance; split work across
instances, not across runners of one instance.
