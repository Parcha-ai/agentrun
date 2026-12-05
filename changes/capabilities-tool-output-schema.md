---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
`GET /v2/capabilities` tools that declare the shape of what a workflow call node gets back now serve it as `output_schema`, a JSON Schema: `pdf_pages` (`{ name, pageCount, dpi, pages: [{ page, image }], text }`) and `llm` (`{ text, model, usage, cost_usd }`). Both schemas are open, so a field a tool adds later never fails a call whose `out` was made from one. Other tools have no `output_schema`.
