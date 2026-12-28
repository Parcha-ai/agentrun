---
packages: @parcha/agentrun-harness-claude
kind: fix
---
Attached Claude Code terminals now see user messages without the leading day line the harness prepends on the first turn of a new day, both live and in replayed history (including steered messages recorded as `queued_command` attachments), while the model, transcript and run timeline remain unchanged.
