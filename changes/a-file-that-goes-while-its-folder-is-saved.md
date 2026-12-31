---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A file that a program writes and renames away again and again doesn't fail the save of a run's folder. A listed file that a read doesn't find, and that is gone or another file by then, is left as the copy has it: the next listing decides whether it was changed or deleted, and at a run's last save one more listing is made at once. A file that is there as it was listed and can't be read fails the save. Where a save fails before an offloaded command is started, the answer says that the command did not run, which files were not saved and why, and to make the same call again.
