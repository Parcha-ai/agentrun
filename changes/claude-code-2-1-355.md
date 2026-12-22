---
packages: @parcha/agentrun, @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: feature
---
Claude Code runs on 2.1.355 (Claude Agent SDK 0.3.355), from 2.1.286. A session started on the old version goes on with the new one, and the other way round. What a customer sees stays as it was: a session that names its model keeps it, the terminal summarises a long conversation at the model's own context window (200K for a model that is not Claude), and thinking is shown as before. In the terminal, Opus 5.6 and Haiku 5.5 now have their full 1M window before it summarises; the old version did not know them and stopped at 200K. In a hosted run, one answer on Haiku 5.5 can now be up to 128K tokens, as on Sonnet 5.5, where it was cut at 32K. Opus 5.6 stays at 32K. A host that brings its own SDK installs `@anthropic-ai/claude-agent-sdk@0.3.355`. The refusal of a tool whose schema has `anyOf`, `allOf` or `oneOf` at its root now says that Claude takes no such tool.
