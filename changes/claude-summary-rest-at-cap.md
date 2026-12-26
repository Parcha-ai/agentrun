---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A Claude Code run whose summary the host refused because the run rests (its cap, a park, a stop) is no longer told that its summary failed, and the refusal doesn't count toward the three failed summaries that end a turn. The run rests in the cap's words, and after a raise it goes on with the summary.
