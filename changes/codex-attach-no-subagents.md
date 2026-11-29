---
packages: @parcha/agentrun-serve
kind: fix
---
`agentrun codex`'s session config turns Codex's sub-agents off (`[agents] enabled = false`), as the headless Codex harness does. The attach policy already offered none of the collaboration tools, but Codex still sent a model its catalog marks V2 (gpt-6.1-sol among them) a developer message saying it could spawn sub-agents: about 2.7k characters on every request, contradicting the tools it had.
