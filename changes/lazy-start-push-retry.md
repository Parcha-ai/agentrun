---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose sandbox starts at its first tool call no longer ends when that new sandbox goes away or stops answering while the run's synced folder is pushed into it. Before, one such failure ended the whole run with "could not start a sandbox computer ... Try again, and a new one starts.", even hours into a resumed run, and no second sandbox was made. Now the claim lets the failed sandbox go and starts one more in its place, under a create request of its own (`<run>#<epoch>#start-2`), so a provider never hands back the one let go. The folder is whole on the run's disk, so the new one gets all of it. The run ends only if that second sandbox fails the same way. A kept computer taken back at a park is never swapped this way, since its copy of the folder may be newer than the disk's. A failure on the disk's side, a folder over a cap, or a read-back that does not match still ends the start at once, as before.
