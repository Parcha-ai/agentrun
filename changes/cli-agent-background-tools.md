---
packages: @parcha/agentrun
kind: feature
---
The agent `agentrun codex` and `agentrun claude` make for you now has the background-command tools (`bash_background`, `bash_output`, `bash_input`, `bash_signal`, `bash_list`), so a server or a long test suite outlives one shell call. An agent made before, whose tools are still exactly `read`, `write` and `bash`, is given them on its next start: a new revision with its tools alone changed. An agent whose tools you changed is left as it is, and a start goes on if the save is refused. A background command still ends when its run does.
