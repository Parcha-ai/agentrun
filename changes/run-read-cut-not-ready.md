---
packages: @parcha/agentrun-serve
kind: fix
---
When the check of what a person typed to a run can't be made in time, `GET /runs/{id}` answers 503 with `Retry-After`, as its timeline did, and no longer a run with nothing to show. A start or a message is still answered, with the run withheld.
