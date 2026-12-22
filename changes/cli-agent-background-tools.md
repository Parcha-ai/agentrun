---
packages: @parcha/agentrun
kind: feature
---
The agent `agentrun codex` and `agentrun claude` make for you now has `edit` and the background-command tools (`bash_background`, `bash_output`, `bash_input`, `bash_signal`, `bash_list`), so a server or a long test suite outlives one shell call. Its instructions also tell it to read a repository's `CLAUDE.md` or `AGENTS.md` before working in it. An agent made before, with its instructions and tools still exactly as made, is given both on its next start, as a new revision. If you edited either, it is left as it is. A start goes on if the save is refused. A background command still ends when its run does.
