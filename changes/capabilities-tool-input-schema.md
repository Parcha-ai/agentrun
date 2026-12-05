---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
`GET /v2/capabilities` tools that declare the args a workflow call node gives them now serve them as `input_schema`, a JSON Schema: `pdf_pages` (`{ path, maxPages?, dpi? }`, with its bounds and defaults) and `llm` (`{ prompt, system?, maxTokens?, tier? }`). An editor draws a call's args as a form from it. Other tools have no `input_schema`.
