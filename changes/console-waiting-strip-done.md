---
packages: @parcha/agentrun-serve
kind: fix
---
A live workflow run's "Waiting on" strip drops a decision in the same refresh that its node or map item turns done on the graph. Before, the strip came from the run's timeline page and the cells from the run's graph, two reads on their own clocks, so a cell could read done while the strip still listed its decision for one more page read.
