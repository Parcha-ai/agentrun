---
packages: @parcha/agentrun-harness-codex
kind: fix
---
On Codex, a model request sent again after its stream broke off is the request that was sent first, and the turn answers once. Text already streamed live is not taken back.
