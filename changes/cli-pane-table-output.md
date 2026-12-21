---
packages: @parcha/agentrun
kind: fix
---
`agentrun panes ls` cuts cells longer than 128 characters with an ellipsis before padding, so one long value no longer makes every row as wide. The CLI also replaces zero-width characters, direction marks, byte order marks and Unicode tags with spaces alongside other controls in printable text.
