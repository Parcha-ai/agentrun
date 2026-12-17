---
packages: @parcha/agentrun-serve
kind: fix
---
An MCP tool or Monid endpoint field whose schema gives it no shape (an object with no `properties`, such as fal's `run_model` `input`, or a list with no `items`) is now offered to the model as either its value or that value written as JSON text. The runner reads the text back into the object or list before the call leaves, so the tool never receives a string. Text that is not JSON of the right kind is refused, and nothing is sent. When a call fails with such a field empty (`{}` or `[]`), the tool's answer now ends with a note that tells the model to send the field as JSON text. Before, particle-1 runs sent fal `run_model` with an empty `input` over and over.
