---
packages: @parcha/agentrun-serve
kind: ci
---
Serve tests wait for runner cleanup before measuring Postgres traffic or reading files, track the grep worker that belongs to the search, and use a controlled clock for the large Composio snapshot.
