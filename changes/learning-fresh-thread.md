---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-harness-acp
kind: fix
---
Some agents keep the instructions a conversation started with in the conversation itself: Codex, and an ACP agent with no system prompt of its own. A Codex thread also keeps the tools it started with. When the launch hook's host refuses, at a later claim, learned corrections or a learned workflow it kept at the claim that started the conversation, a resume of that conversation would still send them: the corrections in its instructions, the workflow's name and description in the `learned_workflow` tool's. The harness now starts a new conversation instead.
- Only then: items kept again, items added at a later claim (the agent not hearing them withholds them, which is no gap), and a session with nothing learned all keep their conversation.
- The run's log gets one line saying the conversation restarted.
- A run that learns is checked at every claim, including one that gives nothing learned (its read of the run's learning failed, or the text was purged since): a thread that started with learned text then restarts too.
- A new Codex thread that resumes a turn an interruption cut off is told about that turn again, as the thread it replaced was. Its note never points it at script output that only the replaced thread holds.
- A new Codex thread starts without the earlier turns. A new ACP session is given the conversation so far as a note.
- How rare: it takes a verdict on a served item flipping from keep to refuse between two claims of one run, after a judge or policy change.
- New: `SessionSpec.withdrawable` and `withdrawnSince` (kernel). The CLI spec gives a digest of each learned item a claim gives (its corrections, each workflow its tool runs). Codex records the digests on its thread, an ACP agent on its session.
- An ACP agent with a system prompt is given each claim's at every load, so nothing changes for it.
