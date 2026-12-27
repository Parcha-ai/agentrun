---
packages: @parcha/agentrun-harness-claude
kind: fix
---
A terminal joined to a Claude Code run now shows one line each time the CLI summarised the conversation to make room. Before, only a summary that failed was told, and the model went on from a summary with no word of it. The run's timeline does not change.
