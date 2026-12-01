---
packages: @parcha/agentrun-harness-claude
kind: fix
---
The claude-agent harness hands the CLI every user message as written: a run's prompt, a follow-up, a steer and a recovery's turn. A message that starts with "/" is no longer run as one of the CLI's own commands, and an "@" mention in it is no longer expanded by the CLI. The model receives the text as the run sent it.
- The CLI adds no per-turn context of its own at a follow-up's start (its token-budget line). The session's first request still carries the CLI's environment note, and the host's skills are listed to the model on its first step.
- One test now pins the options the harness hands the SDK's `query()`: no built-in tools, `permissionMode: 'dontAsk'`, `allowedTools` limited to the session's bridged tools, `settingSources: []`, `strictMcpConfig`, hooks and skill shell commands off, the CLI's environment built from the harness's list, a fresh 0700 config directory per drive, and the model reached through the session's proxy.
