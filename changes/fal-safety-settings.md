---
packages: @parcha/agentrun-serve
kind: fix
---
The built-in fal tool and fal MCP servers keep the safety checker on when a job tries to turn it off. Before pricing and submission, serve sets an explicit `enable_safety_checker` to true, removes `disable_safety_checker: true` and filter levels of `off`, `none`, `block_none` or `disabled`, and limits explicit numeric `safety_tolerance` values to 2. Omitted settings keep the model's defaults. Serve logs the affected key names and leaves unreadable tolerances unchanged.
