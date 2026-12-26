---
packages: @parcha/agentrun-serve
kind: fix
---
On Pi, a tool call that a runner's own stop cut (a deploy) is left open in the run's record, as a killed runner leaves it. The next runner's Pi tells the model that the call was interrupted and may have partially run, and doesn't run it again. Before, the stop's internal words ("the loop stopped (shutdown): it writes nothing more") could stand as the tool's own answer, or the cut tool's error could. A call that ended well as the stop came keeps its answer.
