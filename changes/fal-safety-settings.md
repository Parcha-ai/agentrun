---
packages: @parcha/agentrun-serve
kind: fix
---
The built-in fal tool and fal MCP servers keep the safety checker on when a job tries to turn it off. Before pricing and submission, serve sets an explicit `enable_safety_checker` to true and removes `disable_safety_checker` unless its value is the boolean false. It removes `safety_filter_level` values of `off`, `none`, `block_none` or `disabled`, ignoring case and surrounding whitespace. Serve limits explicit numeric `safety_tolerance` values to 2 and leaves unreadable tolerances unchanged. Omitted settings keep the model's defaults. Serve logs the affected key names.
