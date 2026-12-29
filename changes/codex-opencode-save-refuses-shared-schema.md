---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
On codex and opencode, a save that grants an MCP tool whose input schema the shared schema check refuses (a remote `$ref`, a root that is not an object, a schema that is not valid JSON Schema 2020-12) is refused, naming the tool, as on claude-agent. Before, the save succeeded and every run of the agent failed when its harness opened the session. A saved server's `grant_problems` says it under `codex` and `opencode` too. An agent saved with such a grant before this change has its runs refused at the start (409 `agent_not_runnable`, in the save's words) in place of a 202 whose run then failed, and a trigger on it turns itself off after five refusals in a row, saying so in `trigger.failed`. Save the agent without that tool, or fix the server's schema. pi checks no tool schema and is unchanged.
