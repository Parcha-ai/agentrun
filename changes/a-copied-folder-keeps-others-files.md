---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
Experimental, off by default: with `AGENTRUN_ONE_FILE_SYSTEM=1`, a run on an Archil disk whose computer has a copy of its folder starts in its agent's folder too. Only what the run itself changed is written back to it. A file that two runs changed stays twice.
