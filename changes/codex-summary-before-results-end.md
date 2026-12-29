---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex
kind: fix
---
Codex summarises a long conversation in time on a model with a context window under 163,840 tokens, such as GPT-5.5 through a model gateway (128,000). It summarises by itself at 90% of the window, but a turn stops handing out tool results 16,384 tokens under the window, which comes first there: in one long turn no summary was made, and result after result was answered "not shown". Codex is now told to summarise at 95,232 tokens on a 128,000 window. A model that Codex runs in its code mode is summarised at the same point, which also keeps the summary's own request inside the window. Windows of 163,840 tokens and more are unchanged. A host's own `model_auto_compact_token_limit` can lower that point, not raise it.
