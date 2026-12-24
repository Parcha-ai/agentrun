---
packages: @parcha/agentrun
kind: fix
---
Opening a run with the wrong terminal says which one to use. `agentrun codex --run RUN_ID` on a run of a Claude Code agent said only "Attaching a terminal to this run was refused (403)."; it now says "This run is on Claude Code, which `agentrun codex` can't open. Use `agentrun claude --run RUN_ID`." The same goes for `agentrun claude`, `pi`, `grok` and `muse`. The CLI reads the run and its agent with your own key to say so: where that key may not read them, the agent was changed since the run started, or the refusal has another cause, the line stays as it was.
