---
packages: @parcha/agentrun-serve, @parcha/agentrun-workflow-ui
kind: fix
---
`GET /v2/runs/{id}/graph` serves `run.paused` as the last pause or resume asked, as `POST /v2/runs/{id}/pause` and `/resume` answer it, instead of from the run's status, which moves only once the runner takes the command (about a second later, or after the decisions in flight end). The run page no longer flips back to Working for a moment just after Pause, or back to Paused just after Resume. A resumed run's graph also stops marking its working items held while its status still reads paused.
