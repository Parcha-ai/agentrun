---
packages: @parcha/agentrun-serve
kind: fix
---
A sub-agent's "Subagent done" row no longer reads "```json" when the sub-agent answers in a fenced block. An answer that is one JSON object with a text `answer`, fenced or bare, shows that answer's first line; any other fenced answer shows the code inside the fence.
