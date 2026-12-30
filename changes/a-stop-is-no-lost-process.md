---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
After you press Esc in a joined Claude Code or Codex terminal, your next message goes to the agent as it is: the agent knows from the conversation that you stopped the turn, what it had written and which calls were stopped. Where Codex starts a new conversation after the stop, the agent is told there that you stopped the turn and what became of its calls.
A stopped script that had made calls is told as begun, with those calls and what became of them.
The session's transcript has a `stopped` entry for a turn left open so; `stoppedOpen` reads it. `isStoppedAnswer` knows the answers `stoppedCalls` gives.
