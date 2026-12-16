---
packages: @parcha/agentrun-serve
kind: fix
---
Codex panes can run their first code-mode tool call under the pane jail. Update the jail and server together so the host can reserve its virtual address space with a 4 GiB limit on private writable mappings per process.
