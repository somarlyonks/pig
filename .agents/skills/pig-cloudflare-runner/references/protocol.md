# Runner protocol

All routes are `POST` except `GET /healthz`. Auth: `Authorization: Bearer $PIG_RUNNER_TOKEN`.
Bodies are JSON.

## Briefs

`POST /briefs` with a `WorkBriefRequest` or `ReviewBriefRequest` (see
`src/durable/runner-brief.ts`); the response is the matching `*BriefResult`.
`POST /briefs/:id/cancel` cancels a running brief. Both are idempotent by
`briefId`.

The runner owns its own checkout, mirror cache, tool set, and model proxy
traffic; the Durable Object never sends workspace operations.
