---
packages: @parcha/agentrun-serve
kind: feature
---
`GET /v2/runs/{run_id}/recordings` answers a run's computer, by kind, and the videos recorded of it, as the run read lists them, without reading the rest of the run: it takes as long for a long run as for a short one. The callers who may read the run may read it. `features.runs.recordings` in the capabilities says a server has it. A recording's path is now cut of a run's secrets here and on the run read alike.
