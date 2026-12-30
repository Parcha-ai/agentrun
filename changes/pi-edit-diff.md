---
packages: @parcha/agentrun
kind: feature
---
`agentrun pi` shows what a successful edit changed even when the tool returns no diff. The terminal uses the replacement text from the call, without reading local files or guessing line numbers. It shows up to 40 lines and a count of the rest. Press Ctrl+O to see the full change. When the old and new text across the whole call exceeds 1,000 lines, the terminal shows each changed replacement in order, with its old lines as removals followed by its new lines as additions.
