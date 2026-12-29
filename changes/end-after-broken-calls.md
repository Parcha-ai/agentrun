---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-harness-claude, @parcha/agentrun-serve
kind: fix
---
A model that sends only incomplete tool calls, five answers in a row, ends the run as failed: the sixth request is neither sent nor billed, and the run says "The model kept sending an incomplete tool call. None of these calls was run. Try again in a few minutes." A message given during the turn starts the count again, and so does a complete tool call. A sub-agent has its own count: its refusal does not end the main turn, and its next task starts anew. This holds for Codex, Claude Code, OpenCode and Pi. In the terminals of Claude Code and Codex nothing is counted: the person there can stop it. Codex scripts are plain text and are not counted. On OpenCode, a call that comes back as its own tool "invalid" counts too: it runs nothing.
