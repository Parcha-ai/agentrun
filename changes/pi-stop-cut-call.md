---
packages: @parcha/agentrun-serve
kind: fix
---
On Pi, a tool call that acts and that a runner's own stop cut (a deploy) is left open in the run's record, as a killed runner leaves it: the next runner's Pi tells the model that the call was interrupted and may have partially run, and doesn't run it again. A call that only reads (a file, a web page, a search) isn't run again either: the model reads that it has no result and can call it again. Before, the stop's internal words ("the loop stopped (shutdown): it writes nothing more") could stand as the tool's own answer, or the cut tool's error could. A call that ended well as the stop came keeps its answer. Scripts (`codemode`), `tools_call` and the subagent tool are unchanged.
