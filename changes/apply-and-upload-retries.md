---
packages: @parcha/agentrun-serve
kind: fix
---
A template apply or a file upload retried under its `Idempotency-Key` after the server went down before it answered no longer makes a second agent or a second file. The retried apply finishes the agent the first one made: the triggers it had made stay, and the missing ones are made. The retried upload answers the file the first one made. One server still serves at a time.
- The upload half needs a Postgres store. On SQLite, an upload cut short this way still makes a second file when it is retried.
- A webhook trigger's secret made by the server that went down is not shown again. Rotate it to get one.
