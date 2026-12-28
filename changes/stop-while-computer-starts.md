---
packages: @parcha/agentrun-serve
kind: fix
---
A stop or a cancel now reaches a run whose computer is still starting, also when a person's messages are waiting ahead of it. Before, the runner handed a message to the starting run and waited for its answer, which came only once the computer was up, so the stop behind it was held back until then; with two messages waiting, a stopped Claude Code or Codex run opened again and answered both. Now the start is cut at once, no model request is made, the run stays stopped, and each message says in `refused_messages` why it did not run.
