---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
Claude Code summarises a long conversation where it does by itself, in runs and in terminals: at 400,000 tokens on models that take 1M, at the model's own window on smaller ones, and never past the input where the model's price rises. A summary that fails is told to the person with its reason, and after the third in a row the turn ends as failed.
