---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
Claude Code can summarise a long conversation on Claude Opus 5, 5.5 and 5.6. The model proxy refused the one beta value the pinned CLI adds to that request, `fallback-credit-2026-06-01`, so the conversation stayed at a full context window and the results of later tools were withheld from the model. The proxy now admits that value for a Claude Code session, and only there. It still refuses a request that would use the credit: one with `fallback_credit_token` in its body, or on another model than the run's. When the proxy refuses a beta value, its log line now names the value.
