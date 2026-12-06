---
packages: @parcha/agentrun-serve
kind: feature
---
In the workflow editor, a tool call's `args` is a field for each argument when the server serves the tool's input schema (`capabilities.tools[].input_schema`): each argument is picked among the names the node may read (`{item}`), among an enum's values, or typed as its type reads (a number in the tool's bounds, refused there otherwise). Args the schema does not describe, and a tool with no input schema, keep the JSON box.
