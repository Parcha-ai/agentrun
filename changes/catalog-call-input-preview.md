---
packages: @parcha/agentrun-serve
kind: fix
---
An MCP or monid call's `tool_use` row now shows what the call was sent with. Before, `tool_input_preview` read only a fixed list of argument keys (`description`, `command`, `query`, ...), so a call such as fal's `run_model` (`endpoint_id`, `input`) had a null preview on the run's timeline and on its trace's tool span. A call sent with an empty `input` looked the same as one sent with a full prompt. A catalog call with none of those keys now previews its arguments as compact JSON, and empty arguments read `{}`. The JSON goes through the run's redaction as the rest of the row does: a held value in a string, in a property name, or as an all-digit number reads `[redacted]`, and arguments a held value is split across still read `[redacted]` whole. The preview keeps its 500-character bound. A built-in tool's row is unchanged, so what a computer act types is still never shown.
