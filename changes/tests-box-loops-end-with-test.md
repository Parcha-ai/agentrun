---
packages: repo
kind: ci
---
The serve tests' box loops end with the test process that started them. A test killed before its cleanup (a timeout, a stopped run) used to leave its shell loop running under init, writing in a temporary folder until the host restarted. `test/fixtures/box-loop.mjs` starts each loop with a watchdog in its process group that kills the group once the test's process is gone.
