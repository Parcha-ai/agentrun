---
packages: @parcha/agentrun-serve
kind: fix
---
When the check of what a person typed to a run can't be made in time, `GET /runs/{id}` answers 503 with `Retry-After`, as its timeline did, and no longer a run with nothing to show. A start or a message is still answered, with the run withheld. When the check stays unfinished, `GET /runs/{id}` and `GET /runs/{id}/usage` answer with the run's status, times and figures, every word withheld, and `text_not_ready` saying when to read again; the first read without it is whole. A schedule whose last run can't be read then still starts its next run, which is told that the last result can't be read yet.
