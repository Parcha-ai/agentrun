---
packages: @parcha/agentrun
kind: feature
---
`agentrun pi` now draws what a succeeded `edit` call changed even when the result carries no `details.diff`. It renders a coloured diff from the call's arguments (`edits`, including as a JSON string, or a lone `oldText`/`newText`, `old_string`/`new_string`, or `old_text`/`new_text` pair) with no line numbers and without reading files on this machine, separating multiple replacements with a blank line. Long diffs are truncated at 40 lines with a remaining-line count and expand in full with Ctrl+O. Results that already carry `details.diff` still render it directly, failed edits still show only their error, and live turns, reconnects and opened run histories draw identically.
