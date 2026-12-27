---
packages: @parcha/agentrun-serve
kind: feature
---
A computer that dials this server can go on with its run when its runner stops: with `AGENTRUN_DIAL_HANDOVER=1` on the runners, the run's next runner takes over the same computer, with what runs on it. Off by default. One that no runner takes within 2 minutes is ended.
