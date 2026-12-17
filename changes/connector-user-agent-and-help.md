---
packages: @parcha/agentrun
kind: fix
---
Every outbound HTTP request from the connector (`agentrun connect`, `agentrun-connector`, remote execution, device sign-in, and lifecycle hooks) now sends `User-Agent: agentrun-cli/<version>` through one shared request helper instead of Python's default `Python-urllib` header, preventing edge and proxy filters from blocking connector calls before or after sign-in. HTTP 403 responses with a credential and an AgentRun API JSON error now report specific authorization codes (`scope_denied` with `required_scope` when present, `workspace_denied`, `role_denied`, or `permission_denied`) with actionable messages; an unauthenticated 403 or a non-API block page reports `request_blocked` with the HTTP status instead. CLI help, READMEs, and the shipped CLI skill now describe `agentrun connect` across all eight supported coding agents instead of naming only Codex and Claude Code.
