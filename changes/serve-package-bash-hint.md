---
packages: @parcha/agentrun-serve
kind: fix
---
A template package (agent.md) with `bash` in its tools and no computer, on a Mode 2 server whose Archil region has no serverless exec, is now refused with a fix the package can take: `Add computer: [shell] to agent.md`, at field `computer`. It used to say `set computer to {kind: sandbox, provider: ...}`, at `definition.computer`, which agent.md's own check refuses, since its `computer` takes only `default` or a list of `shell` and `none`. The plan (`dry_run`), the apply, and an apply with `agent_id` all give the new words. POST /agents, a definition edit and a deploy keep the definition's words and field.
