---
packages: @parcha/agentrun-serve
kind: fix
---
`agentrun-serve workspace-backfill` no longer puts an agent the server owns in a workspace. An agent whose external source is among the server's own (`SERVER_SOURCES`: the shared agents behind its in-process starts, such as a held computer's) serves every workspace only while it is in none; once the backfill named it in one, every workspace's next start of that kind answered 404 until the change was undone. The backfill now never writes such an agent. One in no workspace is skipped (`skipped: a server-owned agent, shared by every workspace, stays in no workspace`), and one a workspace already holds is named (`refused: a server-owned agent in <workspace>: the server's own starts answer 404 until its workspace is cleared`), dry run included; either exits 1, as a refused agent does. Every other agent is set as before. There is no flag to adopt one.
