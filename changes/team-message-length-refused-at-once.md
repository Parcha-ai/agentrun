---
packages: @parcha/agentrun-serve
kind: fix
---
The `team` tool's `start` and `message` actions now refuse `content` past the 20,000-character message limit at once—accounting for the sender line added to messages between agents—instead of writing a trigger row that fails later at delivery with `input_invalid`. The refusal names the limit and the text's length, leaves rows and team counts unchanged, and `TEAM_DESCRIPTION` names the limit.
