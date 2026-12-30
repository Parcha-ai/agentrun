---
packages: @parcha/agentrun-serve
kind: fix
---
`GET /v2/runs/{run_id}` of a held computer names the same `computer.held.until` as `GET /v2/computers/held/{id}`: the time of its `limits.max_seconds` where that is before the end of its hold's minutes.
