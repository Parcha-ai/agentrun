---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: fix
---
The cost of a stopped request whose answer reported no input is now estimated from the request's size and the last billed request of its conversation, not from the size bound.
The cap, holds, `usd` and `bookedUsd` are unchanged.
