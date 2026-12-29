---
packages: @parcha/agentrun
kind: fix
---
EXPERIMENTAL: on AgentRun cloud, `agentrun codex` with no `--agent` now says what a workspace member can do when the Codex agent made for them can't be made or run. A create refused for your role in the workspace (403 with reason `role_denied`) reads "making the Codex agent for you needs a workspace role that can deploy agents; ask a workspace admin for one, or name an agent with --agent AGENT_ID", followed by the server's words, exit 4. Any other 403, such as a key without the deploy scope, keeps the server's words alone. An archived agent made for you reads "A workspace admin can unarchive it with `agentrun agents unarchive X`", or name another with `--agent`.
