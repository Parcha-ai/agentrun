---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex
kind: fix
---
After you stop an answer while it is written, "shorter" or "go on" means something to the agent: with your next message it is told that you stopped it and what it had written until then. Claude Code, Codex and pi each left the cut answer out of their next request. A long one is shortened in the middle: its first 1,000 and last 3,000 characters.
`AdapterFacts` has `dropsCutAnswer`, set by the Claude Code and Codex adapters.
