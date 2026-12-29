---
packages: @parcha/agentrun
kind: fix
---
Keep U+200C and U+200D in message text, thinking parts, tool inputs, and tool results in `agentrun pi`, `agentrun grok`, and `agentrun muse` so joined emoji and Persian words draw whole in the terminal, while continuing to strip them from names, ids, refusals, and one-line command output.
