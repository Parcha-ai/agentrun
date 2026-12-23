---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A Grok Build session goes on after its first turn on a host that gives each start its own folder, as AgentRun's server does, and runs as AgentRun's agent on every turn. Before, every later turn there failed with `session/prompt failed: Invalid params`: Grok goes by the folder and the agent it saved with the session, whatever a start gives it, and that folder was gone. Each start now writes that record itself, with its own work folder and the recipe's agent, and Grok's `data.sqlite` is no longer kept between starts. The model proxy refuses a Grok request that offers any tool but Grok's two MCP tools, where it took the others out; `GROK_BUILTINS` is no longer exported. The `beforeStart` option of `acpAdapter` is also given the start's HOME and work folder.
