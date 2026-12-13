---
packages: @parcha/agentrun
kind: fix
---
The connector's remote replies and new turns run their tools read-only by default (Claude in plan mode without shell or file-writing tools, Codex in its read-only sandbox, Goose with no tools) and are refused on any other harness, and `agentrun connect` says that they run unattended; `--remote-tools own-config` runs them on every harness with your own CLI permission settings. Setup capture and shared session text now redact every secret shape the connector ships (URL passwords, Google API keys, AgentRun keys and the rest), MCP server URLs lose path segments that read as tokens, and a reply cost that is not a finite, non-negative number is dropped.
