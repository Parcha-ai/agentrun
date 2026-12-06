---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL: a pane's instructions are put together in one place for all four CLIs (`runner/pane-instructions.ts`): the agent's own instructions and the repository note as before, then sections the server generates for each claim. A section source declares its ids up front; two sources declaring one id refuse the runner's start, a source that throws or takes over 2 s is skipped with a log line, and a body is cut at 2 KB. With no source, a pane is told exactly what it was told before.
