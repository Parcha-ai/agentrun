---
packages: @parcha/agentrun-serve
kind: fix
---
Serve now uses the shared run state checks for stop notifications and browser wait cleanup, with no change in behaviour. A cancellation that the store has not refused still clears the browser wait even when the run row alone would keep it.
