---
packages: @parcha/agentrun-serve
kind: fix
---
A person's stop now also stops a message the run had not begun. Before, a follow-up sent to a finished run and stopped within seconds, while the run's computer was still starting, opened the run again and ran after the stop. Now the run stays stopped, and the person's messages sent before that stop are refused and listed in the run's `refused_messages`: "the run was stopped before this message was taken, so it did not run: send it again". A message sent after the stop opens the run as before. A stop in the middle of a turn is as it was: a message sent while the turn ran is the run's next turn.
- A Codex or Claude Code run stores a mark before it hands a reopened run's message to the CLI. A stop that comes between the two refuses the message as "it may have started", and it is never run a second time. A runner lost between the two sends the message again, once, and the run says so.
