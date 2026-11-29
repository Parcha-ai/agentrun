---
packages: @parcha/agentrun
kind: breaking
---
`agentrun deploy` no longer makes a new agent when the agent its lock names is not on the target. A target answers another workspace's agent the same way it answers a deleted one (404), so the old behaviour could deploy a second agent into the wrong workspace. Deploy now exits 2, writes nothing, and leaves the lock untouched. The message says why: the agent was deleted there, or it belongs to another workspace.
A script or CI job that relied on a redeploy after the agent was deleted must now pass `--agent new` to make another agent (the lock then names it), or `--agent ID` to deploy onto an existing one. Signing in to the workspace that has the agent also fixes it.
