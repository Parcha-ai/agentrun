---
packages: @parcha/agentrun, @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: fix
---
Claude Code runs on 2.1.358 (Claude Agent SDK 0.3.358), from 2.1.355: Anthropic's bug fixes of those three releases. The tools, the prompt, the models' limits and the permissions are the same. A session started on the old version goes on with the new one, and the other way round. A host that brings its own SDK installs `@anthropic-ai/claude-agent-sdk@0.3.358`.
