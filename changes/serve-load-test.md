---
packages: repo
kind: ci
---
`packages/serve/load-test` runs builds of the server under the same data and requests on Postgres and compares their route times and event-loop holds. It runs on demand only: no pull request or release waits for it.
