---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex
kind: fix
---
In an attached Claude or Codex terminal, a message sent while a turn runs and not read by the model yet when Esc stops that turn is now the run's next turn, on the same open run. Before, the run ended and was opened again with the message, so the background commands it had started stopped, its computer could be replaced, and the terminal lost its connection for a moment and drew the message twice. In a Claude run, two messages sent at the same moment right after an Esc both reach the model; before, one of them could stay unsent.
