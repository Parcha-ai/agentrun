---
packages: @parcha/agentrun-serve
kind: fix
---
An apply with `agent_id` of a template package that became agentic again, onto the workflow agent its earlier version made, now places the agent as a fresh apply of that package would, whatever tools the package names. A package naming a shell tool (`tools: [read, bash]`) goes in this server's box with its tools as named, where it was saved with no place. Where this server has no box and the runner has no shell (Mode 1), a package naming no tools is refused at the update, and in its `dry_run`, in the fresh apply's words (422 under `definition.place`), where it was saved on the runner with no tools; the workflow revision stays current.
