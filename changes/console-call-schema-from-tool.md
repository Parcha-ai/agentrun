---
packages: @parcha/agentrun-serve
kind: feature
---
In the workflow editor, "Add a schema" on a tool call starts from the tool's own output schema when the server serves one (`capabilities.tools[].output_schema`, today `pdf_pages` and `llm`), so later steps can pick the result's fields (`call.text`, `call.pages`) without writing the schema by hand. A tool without one still gets an open schema.
