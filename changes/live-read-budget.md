---
packages: @parcha/agentrun-serve
kind: fix
---
Reading usage on a live run skips the timeline. Concurrent views of the same journal share its scans and rendering, and long timelines let other requests run between batches of rows.
