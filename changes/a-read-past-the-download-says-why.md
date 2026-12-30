---
packages: @parcha/agentrun-computer
kind: fix
---
When a Daytona or boxd computer's files are read through its daemon and not as a download, which is slower, the server's log says why, as `event=computer_note`: a file changed while it was copied, the copies being read left no room, or the vendor's status. The line never holds a path or a file's name.
