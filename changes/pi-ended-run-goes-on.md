---
packages: @parcha/agentrun
kind: feature
---
`agentrun pi` keeps the terminal open when a run ended (`completed`) while away or waits on a question: the next message typed there goes through `POST /v2/runs/{run_id}/messages` with an `Idempotency-Key` (reused on a lost answer, new after a refusal) and rejoins once the session is back. One line typed while reconnecting waits and goes in once the run is back, or returns to the editor if the run is waiting on a question or an approval.
