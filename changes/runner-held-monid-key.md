---
packages: @parcha/agentrun-serve
kind: fix
---
A run in a process of its own is no longer handed the server's monid key (`MONID_API_KEY`). Its runner keeps the key and makes each of the run's monid calls for it over the run's channel: only to an endpoint the run's revision pinned, held and booked on the run's ledger as before, with the answer filed in the run's own files as before. Code the run executes can no longer read the key and spend the monid account outside the run's grants and cap. Runs in the runner's own process are unchanged.
