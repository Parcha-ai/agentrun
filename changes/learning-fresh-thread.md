---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-harness-acp
kind: fix
---
Some agents keep the instructions a conversation started with in the conversation itself: Codex, and an ACP agent with no system prompt of its own. When the launch hook's host refuses, at a later claim, learned corrections it kept at the claim that started the conversation, a resume of that conversation would still send them. The harness now starts a new conversation instead.
- Only then: corrections kept again, corrections added at a later claim (the agent not hearing them withholds them, which is no gap), and a session with nothing learned all keep their conversation.
- The run's log gets one line saying the conversation restarted.
- A new Codex thread starts without the earlier turns. A new ACP session is given the conversation so far as a note.
- How rare: it takes a verdict on a served correction flipping from keep to refuse between two claims of one run, after a judge or policy change.
- New: `SessionSpec.withdrawable` and `withdrawnSince` (kernel). The CLI spec gives the digest of the corrections a claim gives. Codex records the digests on its thread, an ACP agent on its session.
- An ACP agent with a system prompt is given each claim's at every load, so nothing changes for it.
