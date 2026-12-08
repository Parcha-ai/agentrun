---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL: `desk_write`, a pane's tool for the workspace disk's shared folders. A pane on a workspace disk reads the whole disk at `/ws` but can't write it, because `/ws` is read-only to its commands. `desk_write {path, content}` asks the server to write one file for it, through the disk's file API, which the pane never holds:

- It writes under `desk/` (the workspace's notes and instructions, such as `desk/AGENTS.md`) and the pane's own agent's folder, `agents/<agent>/` (its `AGENTS.md`, its notes).
- It never writes another agent's folder, the pane's own workspace (`agents/<agent>/workspace`, which the pane writes directly at `/workspace`), `wt/`, `repos/` or the disk's root. Paths follow the same rules as a person's write through `PUT /v2/workspace/disk/files/{path}`.
- A path may be given as the disk holds it (`desk/notes.md`) or as the pane reads it (`/ws/desk/notes.md`). A file is at most 128 KiB (so its MCP request fits the pane server's 1 MiB body limit) and is written whole by one PUT, so a reader sees the old file or the new one. Of two writes at once, the last wins.
- Each call is journaled on the run as a tool call. A refusal reaches the agent in words, and nothing is written.
- A pane on its agent's own disk is not offered the tool.
