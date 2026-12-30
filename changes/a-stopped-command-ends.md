---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
When a runner stops while a run's command is still running in its computer, it ends that command, with everything it started, and waits up to 5 seconds to see it ended, all of the run's commands at once. This comes before the folder's last save and before the computer is let go of or kept for the run's next runner. Programs the run started to keep running in the background, and those the computer's owner started through the API, are left running.
