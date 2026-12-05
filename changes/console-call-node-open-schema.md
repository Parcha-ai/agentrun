---
packages: @parcha/agentrun-serve
kind: fix
---
In the workflow editor, "Add a schema" on a call node makes an open schema (`additionalProperties: true`), so later steps keep reading the fields the tool returns (`call.text`, `call.pages` from `pdf_pages`). Before, it made the closed empty schema a model node gets, and the editor warned that `call.text` "is excluded by the upstream schema" until the tool's output schema was typed by hand.
