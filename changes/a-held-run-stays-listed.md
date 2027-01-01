---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose turn broke off by itself, and that no wake of its own may open, keeps `pending.broke_off` and stays in `GET /runs?scope=needs_person` when its host stops it (`POST /runs/{run_id}/stop?by_host=true`). A stop by a person or by the run's team takes `broke_off` away, also when it comes after the host's.

A kept list row that says only `stopped`, and carries no listing version, is built again in the background after a start, so a run held this way is listed for its person once it is built.
