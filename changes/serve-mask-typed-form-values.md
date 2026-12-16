---
packages: @parcha/agentrun-serve
kind: fix
---
With content capture on, a tool call's `gen_ai.tool.call.arguments` no longer carries the text an agent types into a page:
- The typed fields (`value`, `values`, `text`, `keys`, `key`, `input`, `option`, `options`) of an object whose `op`, `action`, `kind`, `command` or `type` is a typing action (`fill`, `type`, `type_text`, `insert_text`, `press_text`, `send_keys`, `fill_form`, `press`, `press_key`, `select`, `select_option`), in any key order and any case, and of a tool named for typing (`browser_type`, `…fill_form`, `…__select_option`), become `[typed text, N chars]`.
- A string that types into a page, in any tool's arguments, becomes `[script with typed text, N chars]` whole: a program calling `fill`, `type`, `pressSequentially`, `keyboard.insertText`, `keyboard.down` and the like (spaced, or through `bind`, `call` or `apply`), one that sets a value (`evaluate`, `$eval`, a `.value` or `['value']` assignment), or one naming a typing action.
- Arguments that never became whole JSON (a call its stream cut off) become `[unparsed arguments, N chars]`.

The action, its selector or element id and every other argument are kept. Typed text (a password, a one-time code, an address) is data the run's redactor cannot know, so it no longer reaches the tracing backend.
