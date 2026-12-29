---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A background command a person stops in `agentrun claude` no longer makes the agent take a turn of its own to read that. The agent is told with the person's next message, and `bash_list`, `bash_output`, `bash_input` and `bash_signal` say who stopped it (`stopped_by: "person"`). It stays so when the run paused or changed its runner in between; before, the agent then read that the command had ended by a signal.
