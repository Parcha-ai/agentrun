---
packages: @parcha/agentrun-harness-claude
kind: fix
---
A Claude Code run whose message's turn fails while another message waits now says so on its timeline, before the next message's answer: `This message was not answered: REASON. The run goes on with the next one.`
