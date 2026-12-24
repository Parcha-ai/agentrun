---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: fix
---
Bounds the memory a run's scripts can use. Codex's own scripts in a run can hold about 1 GB of data together where the script jail is on (the limit was about 3.5 GB). When they pass it, the running script ends, the model is told in words, and the run goes on; before, the turn failed. AgentRun's own codemode keeps its 256 MB per script, and a run now has at most four of these, JavaScript and Python together, open at once: the next one waits for its turn and does not fail.
If you go back to an earlier version with the script jail off and it refuses the Codex it finds, remove that Codex install: it is made again.
