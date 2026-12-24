---
packages: @parcha/agentrun-computer, @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A stopped run ends sooner when its sandbox still has files to save. Ending the run's programs no longer waits for a copy of its folder: the last copy, made once they have ended, brings what they wrote, and nothing in the run's end waits on a copy that was given up. When a run's process has to be ended at the end of its grace, the time its computer ran is booked on the run, once, to where it ended, and the run's cost is known where it read unknown before.
