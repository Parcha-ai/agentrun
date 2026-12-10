---
packages: @parcha/agentrun-serve, @parcha/agentrun, @parcha/agentrun-client
kind: feature
---
An agent whose place is a sandbox can name `browser` too: one agent is a shell in a box plus the runner's browser. The browser still runs on the runner (the tool plane's vendor, on the keys the runner holds; no vendor key enters the box), and what it files (its evidence, a screenshot's `save_as`, its downloads) lands in the run's folder the box holds at `/workspace`, so the agent's own tools read it there. Every one of those reads and writes goes through the run's Workspace, which follows no link anywhere on the way, so a link a command in the box plants in the folder turns none of them elsewhere on the server.
- A save or a run of a sandbox-place agent naming `browser` is no longer `422`/`409` with "browser does not run in a sandbox place yet".
- The browser on by default now reaches a sandbox-place agent too: its runs get it at their start unless the agent sets `browser` to deny, where before their record said "browser does not run in a sandbox place yet".
- A new agent that names no place and names a shell tool and `browser` is given the default box (before, it was kept on the runner, and refused at the shell tool in Mode 1).
- `GET /v2/capabilities` no longer marks any tool `runner_only` (the field stays for a tool marked so later); a client that read it reads it as absent, which is false. The console no longer tags the browser Server-only in a box, and `agentrun race` gives a lane in a box the browser too.
