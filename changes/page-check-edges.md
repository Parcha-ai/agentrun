---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: fix
---
The page check's answers and its documentation:
- In `gate`, a search's prose shows `[withheld]` for the address and the title of a withheld result.
- A mark given for one piece of a long text stands at the check's time limit.
- A monid call that is not sent because its price could not be read says why in AgentRun's own words, with monid's status.
- The `judge.pageGuard` documentation names the lines the check uses: `injection` 0.65 with `disclosure` 0.35, for one read and for the mean of a piece's three.
