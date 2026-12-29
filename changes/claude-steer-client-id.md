---
packages: @parcha/agentrun-serve
kind: fix
---
A prompt typed in the Claude Code terminal while the run's turn is working now shows there once. Before, the run sent it back under an id of its own, so the terminal showed it a second time, live and in the history a terminal reads when it joins.
