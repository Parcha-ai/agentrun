---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A run that goes on in a new computer while the one before is still being paused is told that its folder is as it was last saved and that the newest changes may be missing. Each mount by force is a line on the server's log (`archil_forced_mount`), and so is each note of the Archil provider's (`computer_note`).
