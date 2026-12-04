---
packages: @parcha/agentrun-serve
kind: fix
---
A workflow run's graph (`GET /v2/runs/{run_id}/graph`) fills in while the run goes: each decision shows as soon as it is answered, and node and map-item states follow the runner's saved progress. Before, the graph read a live file nothing wrote any more, so it showed no decisions and every item working until the run ended, then everything at once. A workflow run a runner holds now reads `working`, in the run and in its graph, where it read `queued` from start to end.
