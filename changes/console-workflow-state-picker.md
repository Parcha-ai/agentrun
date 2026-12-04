---
packages: @parcha/agentrun-serve
kind: feature
---
The console's workflow node form edits a node's `state`, what its model is given, as a row for each key instead of a JSON box. A value is picked among the names the node can read, with what sets each (the workflow's input, the item a map's body is on, or an earlier node), and written as the placeholder `"{name}"`. Other types any other value: a path into a name (`{item.text}`), an optional read (`{plan?}`) or words with placeholders in them, completing an open placeholder as the field does. A value that is not text stays JSON. Keys are renamed in their place, added (a key named as a name the node can read reads it) and removed, each change one edit of the field and one step of the canvas's undo. A state that is not an object of keys stays a JSON box.
