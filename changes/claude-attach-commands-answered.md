---
packages: @parcha/agentrun-harness-claude
kind: fix
---
`/compact`, `/mcp` and `/agents` typed in a Claude Code terminal joined to a run are answered at once in one sentence. They were sent to the model as a message. Now nothing is sent. A message that only begins like one of them, holds one further on, or has more lines goes to the run as before.
