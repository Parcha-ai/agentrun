---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: feature
---
`agentrun connect` discovers sessions, reports token usage with optional native USD cost when advertised by the server, and streams redacted session details across all eight supported CLI harnesses (`claude`, `codex`, `pi`, `opencode`, `goose`, `cursor`, `antigravity`, and `copilot`). `@parcha/agentrun-serve` advertises and validates optional non-negative `cost_usd` fields on polling usage events.
