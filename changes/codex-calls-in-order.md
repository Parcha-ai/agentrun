---
packages: @parcha/agentrun-harness-codex
kind: fix
---
When Codex makes several tool calls in one answer, they now run in the order it asked for them. Before, a later call could go first when the disk was slow, so two questions to a person could be shown the wrong way round.
