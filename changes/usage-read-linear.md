---
packages: @parcha/agentrun-serve
kind: fix
---
`GET /v2/runs/{run_id}/usage` (and the run reads that count absorbed cost) reads a run's journal a fixed number of times, however many lines it has. It read the whole journal again for each line, and a long run claimed many times has a line per attempt for each model and charger, so one such read held the server's thread for tens of seconds while every other request waited, and clients timed out or got 503s. The lines are unchanged.
