---
packages: @parcha/agentrun-serve
kind: feature
---
A lead with browser send limits can start workers through a launch hook when the host sends `AgentRun-Browser-Sends` for the same account. The worker keeps the lower of the lead's and host's limits per run and per UTC day, including any limit only one names. If the account no longer has limits, a server token can send `none` alone. A missing header or different account prevents the start and the lead sees why in the team list.
