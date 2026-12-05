---
packages: @parcha/agentrun-serve
kind: fix
---
The remote worker bridge starts faster. It used to load the history importer at startup, which brought in the server's store, seal key and trigger adapters. It now loads the importer on the first `history-preview` or `history-export` request. A bridge that only discovers, takes a source snapshot or runs a session no longer loads it. On one idle core, starting the bridge took 1.8 s of CPU and now takes 1.1 s. What each request answers is unchanged.
