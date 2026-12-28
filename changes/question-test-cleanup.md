---
packages: repo
kind: ci
---
The question-beside-a-tool tests now close the model server even when removing a run directory fails. The failure reports remaining paths, sizes, modification times and child process IDs and program names.
