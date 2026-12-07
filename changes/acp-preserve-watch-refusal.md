---
packages: @parcha/agentrun-harness-acp
kind: fix
---
An ACP run reports the process-watch refusal when the watch has already stopped the agent before its prompt. The run ends with `ACP_OWN_TOOL_RAN` and sends no prompt to that agent.
