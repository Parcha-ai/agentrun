---
packages: @parcha/agentrun-computer
kind: fix
---
A new folder on a Daytona or boxd computer is copied into the run's folder by the fast road also while a file in it is being written. The copy holds that file at the size it has when its copy begins, and the next save brings the rest.
