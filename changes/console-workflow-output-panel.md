---
packages: @parcha/agentrun-serve
kind: feature
---
The console's workflow editor edits the workflow's own output beside the canvas, under its input, and the graph's control for both reads "Input and output". The output's path is picked among the names the workflow sets when a run ends: its input's fields and the keys its nodes write outside a map's body or a child workflow (a report's `report_markdown` and a file artifact's `artifact` among them), each with what sets it, or "the whole state" for none. A path off that list (a dotted one) is kept. Its schema is picked among the workflow's schemas, or made new as an object or a list, and a schema only the output names is edited under it as the node form edits a node's. Each change is one step of the canvas's undo, and is `@parcha/agentrun-dsl/edit`'s `setWorkflowField`, with `setSchema` for a new schema.
