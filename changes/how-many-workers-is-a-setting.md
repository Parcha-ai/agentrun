---
packages: @parcha/agentrun-serve
kind: feature
---
The server sets how large a team may be: `AGENTRUN_TEAM_OPEN` (workers open at once, 1 to 30, 5 unset) and `AGENTRUN_TEAM_STARTS` (workers started in all, 1 to 60, 20 unset). A team sends ten messages for each start it may make. A run keeps the numbers it started with.
- With any other value the server starts with the usual number, and one line in its log says so.
- With more than 20 workers, `list` shows less of each one's state, last words and undelivered messages, and names every worker.
