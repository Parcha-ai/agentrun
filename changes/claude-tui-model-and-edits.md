---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude` names the run's model in the terminal's header from the start: a new run, or one with a long conversation, showed Claude Code's own default there. Each file edit the run makes now shows too, as `Update(FILE)`: it was left out.
