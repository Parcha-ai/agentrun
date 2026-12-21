---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, repo
kind: fix
---
Send an answer with an Idempotency-Key, `expect_mode: "answer"` and the pending question's `question_asked_at`. The server saves the acknowledgement with the command. On a lost response, retry the same request or use `resolve_only` to settle it without sending. Hosted servers advertise seven-day recovery in `features.messages.durable_answer`.

MCP tasks report an expired or competing answer to the caller. Repeating the same form and answer recovers the original result.
