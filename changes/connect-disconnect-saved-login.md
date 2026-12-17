---
packages: @parcha/agentrun
kind: fix
---
`agentrun connect disconnect` without `--origin` now forwards the saved CLI login (or `AGENTRUN_BASE_URL` and `AGENTRUN_API_KEY`) when it matches the origin recorded in the connector state directory, instead of prompting for an API key. A saved login for another origin is never forwarded, and an explicit `--origin` still takes precedence.
