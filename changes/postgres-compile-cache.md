---
packages: repo
kind: ci
---
On pull requests, each Postgres shard reuses Node's compiled modules across test processes in its temporary directory. The four shards still run every store test file once.
