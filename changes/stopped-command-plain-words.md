---
packages: @parcha/agentrun-serve
kind: fix
---
On a command line agent (Claude Code, Codex, an agent over ACP), a command that a person's stop or cancel cut now reads "Stopped before it finished." as its result, on the run's page and for the model, after anything the call had already answered. Before, it read "the loop stopped (command): it writes nothing more".
