---
packages: @parcha/agentrun-workflow-ui
kind: feature
---
The workflow editor opens a node's properties in a dialog: double-click the node on the canvas, or pick "Edit properties" in its menu. A click only selects the node. The workflow's input and output open in a dialog of their own from the graph's header. The form no longer sits under the canvas (or beside it on a wide screen), so the canvas keeps its full width and height. The editor opens on the graph alone: **Code** in the graph's header shows the workflow's JSON beside it, the header keeps the check's result (its problems open the code), and JSON that does not parse keeps the code open. A host that wants the code open from the start passes `defaultShowCode`. A node's menu keeps its short names (Wrap in map, Unwrap, ...) and says what each means in a popover beside the item on hover or keyboard focus; for an item that cannot run there, the popover also says why.
