---
packages: @parcha/agentrun-serve
kind: fix
---
Codex panes can run their first code-mode tool call under the pane jail. Update the jail and server together so the host can reserve its virtual address space with a 4 GiB limit on private writable mappings per process.
The model picker, new and resumed threads, and turns keep the run's configured model even when Codex omits it from the catalog. The pane rejects configuration writes that switch models.
GPT-5.5 panes with MCP can use the shell again and still receive the patch tool. The pane omits deferred tool discovery, so MCP tools that GPT-5.5 defers remain unavailable to that model.
