---
packages: @parcha/agentrun-computer, @parcha/agentrun
kind: fix
---
A save of a run's mounted Archil folder is told as done only where the folder still takes writes after it. Requests to the mount itself are the computer's alone: a run's program that makes one meets EPERM. Git, package installs and databases in the folder work as before.
