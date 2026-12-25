---
packages: repo
kind: ci
---
The test that a sub-agent's waiting call is not run once the sub-agent is interrupted now also waits until both of its calls are in the log before it interrupts. Codex hands a script's calls over one after the other, so the interrupt could still come before the second one was on record, and the test then waited for a line that never came.
