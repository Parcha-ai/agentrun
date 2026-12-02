---
packages: @parcha/agentrun-harness-acp, @parcha/agentrun-serve
kind: feature
---
An ACP recipe can say `"ownTools": "refused"` and `"work": "fresh"`, and the shipped Antigravity recipe says both. Under `ownTools` every permission request that is not for an AgentRun tool is answered `reject_once` at once. The server's gate is not asked, whatever the run's approvals say, so agy's shell, file edits and subagents never run on the host. A call of the agent's own with effects that it reports completed, or on Linux any process it starts other than the stdio MCP bridge, fails the run with `ACP_OWN_TOOL_RAN` and ends its process group. Under `work` the agent starts in the session's own work folder, emptied at each start, so a `.agents/mcp_config.json` a lent directory holds never starts a server. The session folder must be the server user's own and writable by no one else (`ACP_WORK_NOT_PRIVATE`).
