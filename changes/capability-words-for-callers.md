---
packages: @parcha/agentrun-serve
kind: fix
---
`GET /v2/capabilities` now words its reasons and notes for the caller who reads them. On a server that serves others (API-only, or with a public URL), a caller who can't write the server's secrets (its API token, any caller of an API-only server) reads each item's facts, available or not, with no remedy: no "save one in Settings", no variable to set where the server starts, and no model gateway address. This covers the harnesses', tools' (their `reason`, `why` and `resolves`), places', learning model's and decision providers' words, fal's summary and `runner_refused`. The owner reads them as before, and so does anyone on a server that serves no one else. The fields that name what the server reads (`secrets`, `switches`, `features.mcp_client.composio_key_envs`, and each `needs` and `missing` list) are unchanged for every caller.
