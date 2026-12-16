---
packages: @parcha/agentrun-serve
kind: fix
---
`agentrun-serve workspace-backfill` no longer puts an agent the server owns in a workspace. The shared agent behind a held computer's start (external source `computers`) serves every workspace only while it is in none; once the backfill named it in one, every workspace's next held start answered 404 until the change was undone. The backfill now skips such an agent, prints `skipped: a server-owned agent, shared by every workspace, stays in no workspace` for it, dry run included, and exits 1 as it does for a refused agent. Every other agent is set as before. There is no flag to adopt one.
