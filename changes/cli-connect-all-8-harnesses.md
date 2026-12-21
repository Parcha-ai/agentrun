---
packages: @parcha/agentrun, @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
`agentrun connect` discovers sessions, reports token usage with optional native USD cost when advertised by the server, and streams redacted session details across all eight supported CLI harnesses (`claude`, `codex`, `pi`, `opencode`, `goose`, `cursor`, `antigravity`, and `copilot`). `@parcha/agentrun-serve` accepts polling observation registration and usage events (including optional non-negative `cost_usd`) across all eight harnesses.
