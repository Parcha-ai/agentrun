---
packages: repo
kind: ci
---
Every `node --test` job of CI keeps its results by name for 7 days (`test-results-*`, beside the Postgres job's `pg-results-*`): each test's name, result and time, and no other text. A test file that exits with 0 before its last test now fails its job, where node's runner counts it as passed; the log names it. `@parcha/pi-browser`'s tests, which start from a script of the package's own, keep none.
