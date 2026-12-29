---
packages: @parcha/agentrun
kind: fix
---
`agentrun grok` and `agentrun muse` say `Failed: <command>` over a command that failed, was stopped, or was refused before it ran. Both terminals said "Ran" over it.
