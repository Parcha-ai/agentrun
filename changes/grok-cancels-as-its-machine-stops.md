---
packages: @parcha/agentrun-harness-acp
kind: fix
---

A run whose agent cancels its own turn because its machine is being stopped is taken up by the next runner. Grok Build does so when the stop signal reaches it before its helper.
