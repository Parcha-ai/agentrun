---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude` refuses `/compact`, `/mcp` and `/agents` without sending anything when the run waits on a question or has ended, matching the refusal while a session is up. The question or end stands as before, and the next message typed goes in.
