---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
`GET /v2/workspace/disk/files` with no `under` lists `desk/`'s files first, then `agents/`'s, each sorted by path, before it stops at 2,000 files. Before, one sort over both put `agents/` first, so a disk with 2,000 or more agent-folder files listed no `desk/` file at all, `desk/AGENTS.md` included. `agentrun fs ls` prints a line on stderr when the list is cut (`truncated`), saying how to list one folder with `--under`. The answer's `complete` is described: it is always true here, since the disk is read as it is now; where the list stopped is `truncated`.
