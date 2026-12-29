---
packages: @parcha/agentrun-serve
kind: fix
---
Fal batches retry a failed write that releases the temporary budget reservation once before approval. If both writes fail, the batch stops before submitting any jobs.
