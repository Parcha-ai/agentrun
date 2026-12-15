---
packages: @parcha/agentrun-serve
kind: fix
---
`GET /runs/{run_id}/usage` for an ended CLI run whose model requests went past its model proxy now has lines (`runusage/11`). It serves what the run booked, the same as for any run: its paid calls and its browser and computers' time, with no line for a meter it used nothing of. It also serves one `tokens` line for its model whose cost is unknown (`usd` null, `so_far_usd` 0, `unpriced` 1, `requests` 0), so `total.usd` is null, as the run's cost already says. Before, such a run answered `reason: "not_booked"` with no lines at all. A host that bills a run's tool calls and computer time from its lines then waited for a figure that never came, and settled without them. Imported, native and SDK runs still answer `not_booked`, and a run at work still answers `running`.
