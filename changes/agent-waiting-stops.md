---
packages: @parcha/agentrun-serve
kind: fix
---
An agent's `runs.waiting` counts turns that broke off by themselves or stopped because of a model login. Either can appear as `runs.top`.
