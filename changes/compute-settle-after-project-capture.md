---
packages: @parcha/agentrun-serve
kind: fix
---
A run that captures a moved project at its end now books its computers' time through the capture. The computers' time was booked before the capture, which can take up to 60 s, so that time was left out of the run's `cost.usd` and shown only as `unheld_quantity` on the run's usage. Their time is now booked after the capture and before the end's cost is read. When the end begins, the meters stop asking for the next stretch, so a cap with no room for one can no longer pause a run that is ending: the end books that time as owed. A park, a shutdown or a lost claim books the time as before.
