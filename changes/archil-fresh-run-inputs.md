---
packages: @parcha/agentrun-serve
kind: fix
---
A fresh Mode 2 run's inputs step makes 6 Archil calls where it made 14, on an Archil that makes no folder above a put. The claim's open makes the run's folder from the top down: the folder above it goes first, so the folder's own put lands at once instead of after a 404 and a walk up. The exec spill folder's start sweep runs beside that check instead of after it. When the open just made the folder, the runner puts `inputs/` and then `inputs/message.md` without first looking for a message that cannot be there. A folder that was already there (a resumed or retried claim) is read as before.
