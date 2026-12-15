---
packages: @parcha/agentrun-serve
kind: fix
---
Remote connector polling no longer reports a cancellation when its expiry update loses to a renewal or completion. A lease or dispatch deadline at the poll's current time counts as expired, matching the requesting run.
