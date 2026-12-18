---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
`GET /usage` reports computer time on its own meter: the served `Meter` enum has a new value, `compute_time` (marked `computemeter/1`), and `GET /usage?group_by=meter` answers a `compute_time` line with the dollars a run's ledger booked for the computers it made, the sum of its `GET /runs/{run_id}/usage` `compute_time` lines. Those dollars were on the `tools` line before, so `tools` is now paid tool calls alone. The line has `usd` and no `quantity` or `unit`, as `tools` has none. `GET /capabilities`' `features.usage.meters` lists `compute_time`. A client that switches on `meter` should take `compute_time`, and should show any meter it does not know by its name with its `usd`.
