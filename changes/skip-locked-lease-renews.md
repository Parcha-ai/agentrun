---
packages: @parcha/agentrun-serve
kind: fix
---
A Postgres runner can renew its other runs while a transaction holds one run's row. It briefly retries skipped rows after committing the unobstructed renewals. A run still locked at the end of the tick keeps its existing lease deadline. A late revival retries within its original window, and the run's writes wait for it to settle.
