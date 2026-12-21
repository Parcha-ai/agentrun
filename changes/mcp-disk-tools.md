---
packages: @parcha/agentrun-serve
kind: feature
---
Coding agents can now use the workspace's Archil disk through `/v2/mcp`. `disks_list` shows each agent's folder, `disks_files` lists files and `disks_read` returns up to 64 KiB of text and a download URL. `disks_write` creates or replaces a text file and `disks_delete` removes one file, only under `desk/` and `agents/<agent>/`. `disks_code` runs a script over those tools in one call, as `computers_code` does over the computer tools, and `disks_search` answers its typed `disks` API. If the tools answer `not_found` because the workspace has no disk, make it with `agentrun fs setup` or `POST /v2/workspace/disk`. Like `computers_code`, `disks_code` is refused as an MCP grant, because a script can call other tools: grant the direct tools instead.
