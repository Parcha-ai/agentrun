---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL (a Codex pane): a pane's start fetches the runner's pinned Codex while the agent's repository is cloned, not after it. The fetch goes into the server's data directory instead of the machine's home, so a hosted server, whose home is new at each deploy, fetches it once. Measured on a hosted server: the fetch took 11 s, and the clone 17 s on an agent's first start.
