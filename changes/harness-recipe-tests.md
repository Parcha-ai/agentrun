---
packages: repo
kind: ci
---
Split the 107 harness recipe tests between recipe checks and runner behavior so CI can schedule each file separately. Both files also run in the Postgres jobs.
