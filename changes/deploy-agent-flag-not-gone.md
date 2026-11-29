---
packages: @parcha/agentrun
kind: fix
---
`agentrun deploy --agent new` (or `--agent ID`) with a lock whose agent the target doesn't show to this sign-in no longer says that agent "is gone". A hosted target answers another workspace's agent as it answers a deleted one, so the deploy now says the agent is not on the target for this sign-in (it was deleted there, or it is another workspace's), then goes on with the agent `--agent` names, and the lock names that agent after. A 403 for the lock's agent is read the same way, instead of stopping the deploy with the server's raw refusal.
