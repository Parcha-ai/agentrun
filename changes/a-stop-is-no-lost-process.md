---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
After you press Esc in a joined Claude Code or Codex terminal, the agent is no longer told with your next message that "the process running it stopped" and that it should "carry on with the task". You stopped the turn; no process was lost. What it had written, and which calls were stopped, it still reads in the conversation.
The session's transcript has a `stopped` entry for a turn left open so; `stoppedOpen` reads it.
