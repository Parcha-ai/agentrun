---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: feature
---
Notify joined Codex and Claude Code terminals once when an API message bringing an MCP tool-server credential waits for the run's next claim and the run stays open rather than parking (for example, because a pull request checkout or a running command keeps the run open). Terminals that join while the message is still waiting also receive the notice once; runs that park for the message send no notice.
