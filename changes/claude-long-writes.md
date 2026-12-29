---
packages: @parcha/agentrun-harness-claude
kind: fix
---
Claude Code could refuse earlier writes when it wrote several long files in one message, leaving files missing. Those calls now wait for the message to finish and their transcript entries to reach the log.
