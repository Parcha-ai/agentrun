---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
Claude Code runs work in the window Claude Code itself uses: 400,000 tokens on models that take 1M, the model's own on smaller ones, and never past the input where the model's price rises. The CLI now always summarises a long conversation before its tool results run out of room, also on windows under 100,000 tokens and with many calls at once. A summary that fails is told to the person with its reason, in the run and in an attached terminal, and the turn ends as failed instead of going on without the results.
