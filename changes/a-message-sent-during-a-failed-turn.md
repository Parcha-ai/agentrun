---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex
kind: fix
---
A message sent while a Claude Code or Codex turn runs is no longer refused because that turn failed (a content filter, a refused request): if the model does not have it, it is the run's next turn, and the failure stays in the timeline. An adapter session may implement `lost(id)` to say that a message handed to its program never reached its history.
