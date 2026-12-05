---
packages: @parcha/agentrun-serve
kind: fix
---
In the workflow editor, a call node from the palette shows its `via` as a picker of `tool`, `executor` and `shell` that reads "Pick one". Before, the palette's `via: ""` was no value the picker lists, so the form fell back to a JSON box and a person had to type `"tool"` with its quotes. Any required choice left empty now reads "Pick one" rather than "Not set".
