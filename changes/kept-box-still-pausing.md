---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A kept Archil sandbox whose pause outlasts the request is no longer lost. The first pause of a sandbox writes all its memory and can take minutes.
- The provider reads the sandbox again after a pause request that did not answer, and counts one still pausing as parked.
- A claim that finds its kept sandbox pausing says it is getting it back, waits up to `parkedMs` (default 5 minutes), and takes the same sandbox. A stop or shutdown during the wait leaves it kept. One that comes while the sandbox is being resumed waits for that answer, then pauses it again. A claim that lost the run puts nothing back.
- Past that bound the claim goes on with a new sandbox, the agent is told it is new, and none of the turn's tries is spent. The old one is deleted once Archil allows it.
- A sandbox still pausing is never asked to be deleted.
- A run still going when a runner's drain ends keeps its sandbox too. The claim's Archil keys now last until that sandbox is parked: they go at the claim's release, and no later than the end of the runner's close window. A lost claim still drops them at once.
