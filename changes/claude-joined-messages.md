---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun-serve
kind: fix
---
Two or more messages waiting at once in a Claude Code run are no longer sent to the model a second time. Claude Code hands such messages to the model as one, and only the last was marked as delivered, so the next wake or a restart sent the others again. A terminal that joins the run also no longer shows them twice.
- The harness conformance suite has a new case, `messages-waiting-together`: two messages that wait when a runner takes the run are each on the record once, and each one's row is taken. A harness module that takes no message from a person lists it under `unsupported`, as it does `message-mid-turn-kept`.
