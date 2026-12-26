---
packages: @parcha/agentrun-serve
kind: fix
---
An open-egress pane's instruction files on the workspace disk (AGENTS.md, else CLAUDE.md) are cut with the run's redactor on more text than the 64 KiB a pane keeps: each is read up to 128 KiB beside the pane's setup, cut once every key granted to the agent is read, and only then trimmed to 64 KiB at a character's start, so a held value that runs past the limit is cut whole instead of kept in part. When the read fills those 128 KiB, its last word is left out before the cut, and so is the longest tail that is the start of a held value (or of a held JSON value's secret field), as written, JSON-escaped or base64 encoded and whitespace aside, where that value goes on past a space or the tail starts a word, and a private key block the read ends inside; a held value the text ends with whole is left to the cut, which marks its place. Other panes read their instruction files as before.
Separately, a learned workflow's check no longer waits on a run that keeps an egress this server does not read when that run came with an uploaded file: such a run is never an input, so with no other input the check is decided.
