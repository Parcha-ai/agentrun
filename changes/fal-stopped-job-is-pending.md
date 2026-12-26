---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
A `fal` job that was submitted and then cut off by the run's own stop or shutdown, while the tool waited on it or read it, answers `pending: true` with its `request_id` and last status, as one past its deadline does, so it stays collectible at no new charge.
