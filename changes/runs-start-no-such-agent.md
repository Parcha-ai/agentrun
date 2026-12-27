---
packages: @parcha/agentrun
kind: fix
---
`agentrun runs start` with an agent id the server does not have now says so after the server's own error, in the words the terminal commands use, and names the command that lists the ids. `runs start --wait` and `team run` say it too. The line with the start's Idempotency-Key is left out then, as there is no run to get with it. The agent is looked up once, only after the start itself was answered 404. When the agent is there, or the key may not read agents, the server's words stay as they were. Exit codes and output on stdout are unchanged.
