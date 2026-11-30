---
packages: @parcha/agentrun-serve
kind: feature
---
Each server start logs one `run_listing_relist` line: `keyed` says whether it rebuilt the failed runs' listings (their keys moved since the last start, or the server has no seal key), and `marked` says how many rows it marked for a rebuild. It holds a boolean and a count, never a value.
