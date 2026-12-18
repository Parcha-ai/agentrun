---
packages: repo
kind: ci
---
The server load test (`packages/serve/load-test`) can hold the server's loop on each polled read (`--polled-hold-ms`), add a host's sweep of the working runs with its overloaded path (`--sweep`, `--sweep-list-refused`), and start one build as two arms with different variables (`--env NAME:KEY=VALUE`). Its report counts 503s as refused, apart from failures, and says how many launches were answered within 1 s.
