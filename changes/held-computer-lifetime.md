---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: breaking
---
Held computers now expire after 24 hours by default. Operators can set `AGENTRUN_HELD_MAX_SECONDS` (1–604800). Callers can shorten the lifetime with `limits.max_seconds` or MCP `max_seconds`. Longer requests return 422. Read `expires_at` on start, get and list, and handle `ended_by: "expired"` in place of `"cap"` for the computer. Commands killed at expiry still report `"cap"`.
