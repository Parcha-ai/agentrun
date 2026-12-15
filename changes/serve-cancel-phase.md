---
packages: @parcha/agentrun-serve
kind: fix
---
When a run ends cancelled, its journal now records a “Run cancelled” phase so followers see it even while waiting for an answer. Older journals keep their original timelines. If the runner could only save the run status, the status still shows the cancellation.
