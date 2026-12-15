---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: fix
---
A paid tool call a run ended with no figure for no longer leaves the run's paid part unknown. Such a call was cut while it was out (by a person's stop, or by a claim lost mid-call), or settled with no cost (a monid run that said none). Its provider may have billed it, and nothing says what, so it is now the infrastructure's to absorb: on `GET /runs/{id}/usage` it has a `tools` line of its own with `absorbed: "cut_unpriced"`, `billable: false` and `usd: null`, and `held_usd` beside it, what the run's cap held for its calls (null for a run with no cap). The hold is never booked as the charge. `cost.tools_usd` on the run read leaves the call out, so an ended run's paid part reads what its calls with a figure cost, where it read null before. A provider charge read back later (a fal job's receipt) still books on the call's own line, and that call is not absorbed. While the run is at work nothing changes.

Public API: the usage line's `absorbed` enum gains `cut_unpriced` (`runusage/11`), and lines gain `held_usd`. A client that switches on `absorbed` should treat a value it does not know as absorbed and not billable.

A monid run the server asked to stop is now read for up to 15 seconds after monid takes the stop, so the call settles at monid's own figure for how the run ended (a `STOPPED` run's cost) instead of unknown. When that read finds no end, the call keeps monid's run id as its receipt beside its unknown figure, and is absorbed at the run's end.
