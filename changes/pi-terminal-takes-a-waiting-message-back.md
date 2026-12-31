---
packages: @parcha/agentrun
kind: fix
---
In `agentrun pi`, Esc now takes back a message that still waits for the run to wake, attach or reconnect: it is not sent, and its words go back into the editor.
