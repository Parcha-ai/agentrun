---
packages: @parcha/agentrun-computer
kind: fix
---
A Daytona computer's log stream and a synced folder's sync no longer hold the runner's event loop for seconds on a heavy folder. The stream now joins a line of a daemon's answer once, at its end, instead of joining and searching the whole line again at each 1 KiB frame. A sync now files each changed file under its new directory by its own path, instead of testing every new directory against every changed file. Held that long, a runner could not renew its claims, lost the run three times in a row and failed it.
