---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL: a queued pane no runner ever claimed, asked to stop or cancel and then replaced by a start of its name, now shows "Run cancelled" on its timeline, as any cancelled pane does. The transaction that ends it writes its journal's end, the end a pane's stop writes, marked as cancelled, so `GET /runs/{run_id}/timeline` reads the phase at the run's end. Its cost is unchanged: a known $0 when it held nothing.
