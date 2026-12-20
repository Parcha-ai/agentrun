---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: feature
---
A person's `!command` in a Codex TUI attached to a regular Codex-harness run (`agentrun codex`) now runs in the run's computer, as the model's bash would. Before, the TUI exited on one, with "thread/shellCommand failed in TUI". The run's front answers it the way a pane's front does:
- Only a run with a computer and the `bash` tool granted takes one. An archived run, a run of an archived agent, or a cancelled run takes none, as it takes no message.
- It first applies the checks a turn of that person's gets. With the message check on (`AGENTRUN_MESSAGE_CHECK=1`), the launch hook's host is asked about the command's text as it is about an attach turn's. The check is made as the person the server named at the attach, taken only with the server's proof for the run. A refused or unanswered command, or one naming a person the server did not name, never runs and is not recorded.
- A command the run's cut changes (one naming a value the run holds, or text that looks like a secret) is never run. A placeholder in it would be live shell. The cut text alone is what is checked and shown.
- It then goes through the run's own gate as a model bash call does, asked as `bash` with its command. The gate applies the bash grant, the settings' deny and ask, the bash policy's command check, the tool quotas (it counts against them for the claim) and the operator's check. Only a plain allow runs it; a deny or an ask says why in its output.
- It runs through the run's own exec, in the run's folder there, with the environment the model's commands get, inside a call's booking as the model's tool calls are. A run's first `!` can therefore start a sandbox not made yet. Its time is cut at what one exec may run (600 s on a computer), and its timeout says so. A command that fails or is stopped gives its quota slot back.
- A client runs at most four at once. A fifth is refused in words until one ends.
- It shows the output in Codex's own notifications for a user shell command.
- It puts Codex's `<user_shell_command>` record into the run's thread, so the model's next turn knows what ran.
- Output and record are cut by the run's redactor before they are cut to size (1 MiB of output, 10,000 characters for the model), so no held value is left in part at either cut.

When the command doesn't run, its output says why: no computer, bash not granted, a check refused, or the gate refused. A command runs beside a working turn, as a pane's did, and a stop of its own turn stops it alone. No new client method is offered: the session's hub records the command itself (`CodexAttachHub.record`).
