---
packages: @parcha/agentrun-harness-claude
kind: fix
---
When Claude Code summarises a long session, it is asked to keep the answers the user got too, so a later request for them is met from the summary and not from guesses or a second reading.
