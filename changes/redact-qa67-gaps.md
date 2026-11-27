---
packages: @parcha/agentrun-serve
kind: fix
---
Redaction reads Python's `\x` escapes outside a quoted string too: a held value split by `\x1b[31m` (or another escaped control or colour) in plain text, or by the same escape written in a JSON string, is withheld on the run view, its timeline and stream, a call's result and a share's export. Before, Python's escapes were read only inside a string an apostrophe opens, so the bare spelling showed the value whole. Output coloured by Python's escapes with no held value shows as before.
- A lone surrogate in a run's message is left out of the message's saved file (`inputs/message.md`), where it was written as U+FFFD. A held value split by one is cut from that file, its cut read and a share's export as it is withheld from the message's other surfaces; before, the file showed both halves around the U+FFFD. A surrogate pair stays.
