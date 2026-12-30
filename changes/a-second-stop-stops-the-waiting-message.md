---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex, @parcha/agentrun-kernel
kind: fix
---
In a joined terminal of Claude Code or Pi each Esc stops one thing: the first the turn that runs, the second the message typed there that waits behind it, whether its turn has begun or not. Messages that already share a turn are stopped together. A stopped message stays on the run's record and is never run again, and the next message carries its words once with a note that it was stopped. One Esc alone leaves the waiting message to run next. A message sent from the console or the API is not taken away before its turn begins. A stop from Codex names a turn and ends that one or nothing.
