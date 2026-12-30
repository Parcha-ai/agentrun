---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
After you press Esc in a joined Claude Code or Codex terminal, the agent is no longer told with your next message that "the process running it stopped" and that it should "carry on with the task". You stopped the turn; no process was lost. What it had written, and which calls were stopped, it still reads in the conversation. Where Codex starts a new conversation after the stop, the agent is told there that you stopped the turn and what became of its calls.
A stopped script that had already made calls is no longer told as "not run": its answer says that it had begun, and names those calls and what became of them.
The session's transcript has a `stopped` entry for a turn left open so; `stoppedOpen` reads it. `isStoppedAnswer` knows the answers `stoppedCalls` gives.
