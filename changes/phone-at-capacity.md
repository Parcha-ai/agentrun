---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---

`computers_providers` shows the phone harness's $3 hourly list price. On a one-device plan, set `PHONE_HARNESS_SESSION_LIMIT=1` on the server so the provider list and `computers_start` explain when the only phone is in use. A start refused by the provider for that limit gives the same reason.
