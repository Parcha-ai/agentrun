---
packages: repo
kind: ci
---
The pane loop's tests are three files (`pane-loop.test.mjs`, `pane-loop-tools.test.mjs` and `pane-loop-layers.test.mjs`, with `pane-loop-support.mjs` for what they share) instead of one, so no one of them holds a test shard for long. Every test keeps its name and its assertions.
