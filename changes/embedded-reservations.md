---
packages: @parcha/agentrun-serve
kind: feature
---
With `AGENTRUN_EMBEDDED_GRANTS`, the API-only workspace backend can read all its reservations in one `GET /v2/embedded-device/reservations`. Each entry gives the provider, profile and status, including unpaired and retired reservations. The single legacy grant and workspaces without grants return 404.
