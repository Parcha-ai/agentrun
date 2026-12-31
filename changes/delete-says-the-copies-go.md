---
packages: @parcha/agentrun-serve
kind: feature
---
The `DELETE` of a run, or of an agent, whose run an import copied to another disk takes `?copies=delete`, which deletes the copies too. Without it the answer is `409 run_has_copies`, before anything is deleted.
