---
packages: @parcha/agentrun-serve
kind: fix
---
When a fal job is still pending after ten minutes, the run can now wait for its files after the model finishes. Follow delivery on the run timeline. The runner checks the same job for up to 25 more minutes, or ten more minutes for a run with a computer. Polling adds no model turn or charge.
