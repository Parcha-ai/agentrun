---
packages: @parcha/agentrun-serve
kind: ci
---
Serve tests inspect temporary files before cleanup and stored files after it. They measure Postgres traffic after release, track the search worker and use a controlled clock for the large Composio snapshot.
