---
packages: @parcha/agentrun-serve
kind: fix
---
A run's tool quota with `ask: true` now puts each call of its tools to a person on the call's own card, with the quota's reason, when the call is nested in a learned_workflow call. Before, a person's allow of the learned_workflow card answered the quota's ask for every call of a tool the card named (one set to ask), and that card never showed the quota's reason. An ask with a reason of its own (a quota's, or a tool's own) is answered only by the call's own approval. A learned workflow served first, which cannot wait part way, refuses such a call in words that name the reason.
