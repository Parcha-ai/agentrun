---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun-kernel
kind: fix
---
A claude-agent run's calls of the CLI's own (its WebSearch, and ToolSearch with the tool search on) are now on the run's record and Timeline, at their start and with their end and what they returned, as the host's tools and Codex's own calls already were. Before, a turn that said a line, searched, then answered had no call between the two messages, and the search showed nowhere on its Timeline. The record now keeps the order the model said things in, so what a turn said after its last call can be told apart from what it said before it. The host's own tools keep their start and end as before.
- `BuiltinCalls`' live `tool_start` now carries `builtin: true`, and its `tool_end` the call's `result`: its output, or its error's text.
