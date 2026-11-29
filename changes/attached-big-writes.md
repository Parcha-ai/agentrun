---
packages: @parcha/agentrun-serve
kind: fix
---
A write bigger than one piece (8 MiB) into a run's folder while the run's computer mounts it now lands. Since the run's writes go through the computer while it mounts the folder, the run's own process wrote through the attached Workspace its runner handed back, and that Workspace's calls were not pieced: `web_save` of a file past the run channel's 32 MiB frame (a 50 MB sanctions list) failed FrameTooLarge ("past the channel's 33554432"). The runner's attach now hands back the attached Workspace with the runner's pieced write and pieced create (`writeNew`, what `web_save` makes) on it, as the run's folder had before it was attached.
