---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex, @parcha/agentrun-kernel
kind: feature
---
A hosted Codex run can use Codex's own sub-agents. It is off: a new operator setting, `AGENTRUN_SUBAGENTS_HARNESSES`, lists the harnesses that may (`codex`), and it starts empty. Where a harness is listed, the `subagents` setting of the run, its agent and the server says whether and how many at once, as it does for panes, and `capabilities.features.subagents.harnesses` names it. Codex holds `max_threads`; its current models hold no nesting depth, so the run's cap is what bounds that.
Each sub-agent is a conversation of its own in the run: its model requests are booked and held under the run's cap, each of its tool calls is put to the same permission check under its name, and its transcript is saved with the run's. A turn ends once every sub-agent has ended and its answer has been read. Stopping the run stops them all. After a restart Codex's main thread is told once which sub-agents were cut off, so it can go on with them, and no call that may not run twice runs again. A run on a model login its host supplies still starts none.
