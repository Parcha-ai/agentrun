---
packages: @parcha/agentrun-serve
kind: fix
---
A conversation's event now reaches a run that waits for a new model key: a host's delivery with a new `model_key` continues it, one without a key is 422, and an install's own event is skipped in words. An event does not open a run a person stopped.
