---
packages: repo
kind: fix
---
The Python client now waits up to two minutes when a 503 reports `server_unavailable`, as the TypeScript client does. GETs, requests with an `Idempotency-Key` and `runs.follow` can resume after a restart without using up their ordinary retries. A run start without a key is still sent once.
