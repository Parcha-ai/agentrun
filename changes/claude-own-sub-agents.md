---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: feature
---
A hosted Claude run can use Claude Code's own sub-agents, once the operator lists `claude-agent` in `AGENTRUN_SUBAGENTS_HARNESSES`, which starts empty. The `subagents` setting's `max_threads` and `max_depth` both hold. As with Codex, each sub-agent is a conversation of its own in the run: its model requests are booked and held under the run's cap, each of its tool calls is put to the same permission check under its name, and its transcript is saved and restored with the run's. The run's turn ends once every sub-agent has ended and its answer has been read, and stopping the run stops them all. After a restart the main conversation is told which sub-agents were cut off and goes on with them, and no call that may not run twice runs again. Its `SendMessage` reaches this run's own sub-agents alone.
