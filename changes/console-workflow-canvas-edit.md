---
packages: @parcha/agentrun-serve
kind: feature
---
The console's workflow editor edits the workflow on its graph as well as in its JSON. Insert points between and around the steps open a palette of node kinds, each inserted as its smallest node (its required fields, with placeholders the validator flags); a node's menu duplicates, moves, wraps it in a chain, map, loop, route or parallel, unwraps it, adds and removes branches, and deletes it; a node is moved by dragging it onto an insert point or from its menu. Each action is one of `@parcha/agentrun-dsl/edit`'s pure edits, and the text becomes the edit's document, so the JSON stays the one source and an edit typed there redraws the graph. An edit the DSL refuses is shown with its reason and changes nothing. Undo and redo on the canvas (Ctrl or Cmd+Z, Shift+Ctrl or Cmd+Z) give back the exact text, and each issue the server's check finds is marked on its node. A past revision, shown read-only, offers none of this.
