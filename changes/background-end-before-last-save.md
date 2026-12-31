---
packages: @parcha/agentrun-serve
kind: fix
---
At a run's end, in a computer the run's folder is copied out of, the run's background commands are ended before the folder's last save. What one writes as it is asked to stop is part of that save, so a file of it that the disk does not take is reported on the run, and the computer is kept for it, as for any other file of that save.
The wait for them is at most 10 s. A closing runner with less time left than that and the save's own makes the save first.
