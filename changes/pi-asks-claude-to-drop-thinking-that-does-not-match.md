---
packages: @parcha/agentrun-serve
kind: fix
---
Pi asks Claude to drop older thinking that a changed history does not match. On the models that check it (Claude Fable 5.2 and 5.1, Mythos 5.2 and 5.1, Opus 5.6 and 5.5, Sonnet 5.6 and 5.5, Haiku 5.5), where the request goes to Claude's Messages API under the model's own id, it carries `thinking.block_binding` with `prefix_mismatch_behavior: "drop_block"` and the beta header `thinking-binding-controls-2026-08-01`, and thinks adaptively. A server in between that takes no such field is asked once more without it. The server logs a line when thinking is dropped from a conversation, and again when more is.
