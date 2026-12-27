---
packages: @parcha/agentrun-serve
kind: fix
---
A run's folder is never made through a symbolic link. A link at any folder between the data folder and a run's own ends the run at its claim, naming the link by its path below the data folder; for a run in a process of its own, so does one on the way to its scratch folder. The data folder itself may still be a link; a link used to put a folder below it on another volume is now refused.
