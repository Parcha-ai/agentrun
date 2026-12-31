---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
When a computer started in place of a lost one ends before it stands, the next call starts another under a request of its own. Starts that fail in a row wait longer each time, at most seven in one turn, and the agent is told when the next one may begin; the next message or wake tries again.
- Where the run's folder is mounted, no new computer starts before the lost one has ended.
- A computer counts from when it stands until it is gone.
- `@parcha/agentrun-computer`: `requestEnded(error)` says whether a create was refused because the computer made for its request has ended.
