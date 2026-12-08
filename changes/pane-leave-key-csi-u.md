---
packages: @parcha/agentrun
kind: fix
---
Ctrl-] leaves `agentrun claude` and `agentrun agy` in terminals that speak the kitty keyboard protocol or xterm's modifyOtherKeys, such as Rex, Ghostty, kitty and WezTerm. Claude Code and agy turn these on, and such a terminal then sends Ctrl-] as `CSI 93;5u` or `CSI 27;5;93~` instead of the byte 0x1d, so before this fix Ctrl-] went to the CLI and the pane could not be left. Ctrl-Shift-], a bare `]` and a key release still go to the CLI.
