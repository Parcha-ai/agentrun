---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: feature
---
A person's `!command` in a Codex TUI attached to a regular Codex-harness run (`agentrun codex`) now runs in the run's computer. Before, the TUI exited on one, with "thread/shellCommand failed in TUI". The run's front answers it the way a pane's front does:
- It first applies the checks a turn of that person's gets. With the message check on (`AGENTRUN_MESSAGE_CHECK=1`), the launch hook's host is asked about the command's text as it is about an attach turn's. The check is made as the person the server named at the attach, taken only with the server's proof for the run. A refused or unanswered command, or one naming a person the server did not name, never runs and is not recorded. What runs and what is recorded is exactly the text the host checked, cut once of what the run holds.
- It runs the command through the run's own exec, in the run's folder there, with the environment the model's commands get.
- It shows the output in Codex's own notifications for a user shell command.
- It puts Codex's `<user_shell_command>` record into the run's thread, so the model's next turn knows what ran.
- Output and record are cut by the run's redactor.

A run with no computer, or a command the checks refuse, runs nothing, and the command's output says why. A command runs beside a working turn, as a pane's did, and a stop of its own turn stops it alone. No new client method is offered: the session's hub records the command itself (`CodexAttachHub.record`).
