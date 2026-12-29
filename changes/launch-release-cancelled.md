---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A launch hook's host can release a firing because its own job was cancelled, without a failure notice: `POST /v2/triggers/{trigger_id}/firings/{firing_id}/release` takes an optional `reason`, `failed` (the default, and what every release did before) or `cancelled`. A firing released as cancelled is `skipped` with the error code `cancelled` and the host's words. Its trigger's room is free at once, no `trigger.failed` goes out, and the trigger's failures in a row are neither added to nor reset. A second release, with either reason, answers the firing as the first one left it, and any other `reason` is a 422.
