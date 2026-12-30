---
packages: @parcha/agentrun
kind: fix
---
`agentrun pi` shows the added empty line in an edit diff drawn from call arguments when the old text ends mid-line and the new text changes words and ends with a line break.
