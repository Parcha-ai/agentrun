---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A person's `!command` that ran in the run's computer from an attached Codex client is now on the run's timeline, so every client of the run reads it, not only the terminal that typed it. It shows as a `tool_use` row and its `tool_result` row with the new `source: "user_shell"` field, `tool_name` `bash`, the summary "You ran `<command>`", the command as `tool_input_preview` and its output as `tool_result_preview`.
- The rows carry exactly what the model's record of the command carries: the command as the checks read it, and its output kept to the record's 10,000 characters, each through the run's redaction (split and encoded forms included) before the cut. The output as it came is never written. The timeline redacts them once more as it reads them, as it does a person's message.
- `tool_status` is `success` only for exit code 0. Any other code reads "exit <code>", a signal reads "ended by a signal", and an unknown end reads so.
- A command the checks, the message check or the run's gate refused, or one the run's cut changed, ran nothing and has no row, as a refused message is written nowhere.
- The rows are the person's: no message, no turn and no tool call of the run's. Message rows, the run's metrics, the answer of a turn, the model's last error and a reopen's reading of the run's end are unchanged by them.
- The Timeline usage row no longer counts the run's computer time as tool calls. Each stretch of a computer's time is booked once per priced resource (memory, vCPU) under no call, and each of those charges was read as a call of its own, so a run whose model made no paid call read "2 metered tool calls". Computer time stays in the row's cost; "metered tool calls" now counts paid tool calls alone, as the run's `/usage` already did. A run whose only cost is its computer's time still has its usage row.
