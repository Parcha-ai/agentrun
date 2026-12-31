---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
Experimental, off by default: with `AGENTRUN_ONE_FILE_SYSTEM=1`, a run on an Archil disk whose computer has a copy of its folder starts in its agent's folder too. Only what the run itself changed is written back to it. A file that two runs changed stays twice: the version of the run that saves stays under its name, and the other stands beside it, or, when the run comes back to its computer, its own does.
