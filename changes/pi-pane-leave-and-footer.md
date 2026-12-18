---
packages: @parcha/agentrun
kind: fix
---
`agentrun pi` leaves a clean shell prompt after Ctrl+D. Before, the key's release event, sent by the terminal in the keyboard protocol pi's screen turns on, reached the shell after the screen stopped and was left on the prompt as `0;5:3u`. The pane now reads and drops the key events still on their way before it stops the screen, as pi's own quit does (up to 1 s). The pane's footer also stays one line at 80 columns: when the line is too wide, the folder (always /workspace) goes first, then the session's name, then the context share, and what still doesn't fit is cut. Before, a footer with the prompt cache's reads in it (`R3.1k`) wrapped "context" onto a second line.
