---
packages: @parcha/agentrun-serve
kind: fix
---
With content capture on, a tool call's `gen_ai.tool.call.arguments` no longer carries the text an agent types into a page. The value of a fill or type action (an object whose `op`, `action`, `kind`, `command` or `type` is `fill`, `type`, `type_text`, `insert_text`, `press_text`, `send_keys` or `fill_form`), the fields of a tool named for typing (`browser_type`, `…fill_form`, `…__fill`) and the same actions written inside a code-mode script are each replaced by `[typed text, N chars]`. The action, its selector or element id and every other argument are kept. Typed text (a password, a one-time code, an address) is data the run's redactor cannot know, so it no longer reaches the tracing backend.
