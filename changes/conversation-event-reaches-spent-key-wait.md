---
packages: @parcha/agentrun-serve
kind: fix
---
A conversation's event reaches a run that waits on a spent model key: a host's delivery with a new `model_key` continues it, one without a key is 422, and an install's own event is skipped in words. Each ended in an internal error before.
