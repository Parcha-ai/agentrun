---
packages: @parcha/agentrun-harness-acp, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex, @parcha/agentrun-kernel
kind: feature
---
The results of several tool calls in one answer now reach Codex, Grok Build, Muse Code and Claude Code on a window past 200,000 tokens without being cut to what the window has left. Each of these programs summarises its conversation by itself when the window fills. The limit on each single result stays. A Codex conversation taken up by a new process while calls were still running keeps its size, so Codex summarises it in time there too. Claude Code on a window up to 200,000 tokens, OpenCode and Pi keep both limits.
