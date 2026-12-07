---
packages: @parcha/agentrun-serve
kind: fix
---
A pane run's status now follows its session's turns. Before, a live pane read `working`/`idle` at all times, even while a turn ran, so the console couldn't tell a running turn from a finished one and never offered Stop for one. The pane now journals each turn's start and end (`agentrun.pane.turn`) from the work it already tracks: a model request, a call in its sandbox, a person's command. The turn ends once nothing has worked for 1.5 s. A live pane reads `working`/`working` while a turn runs, and `working`/`idle` (between turns) once it ends. This holds for codex, pi, Claude Code and agy panes. A parked pane is unchanged (`input_required`/`idle`). In the console, an agentic run that reads `working`/`idle` is now labeled "Between turns", as its factory card already was, instead of "Working", and its status icon stops spinning. A workflow run still reads "Working".
