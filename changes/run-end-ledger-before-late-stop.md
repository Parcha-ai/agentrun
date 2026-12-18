---
packages: @parcha/agentrun-serve
kind: fix
---
A person's stop that comes while a run's end waits for its runner's ledger now ends the run stopped, with the stop taken. Before, a run in a process of its own read its late stop, then waited for the runner's ledger writes at its end commit: a stop in that wait came after the read, so the run ended completed and the stop was refused in the ended run's words. The run's end now waits for those writes before it reads its cost and its late stop, so the cost it reads includes them too. That wait and the end commit's share one release margin, so a write that outlasts it holds nothing between the late stop's read and the commit, and a runner that never answers the ask holds the end no longer than that margin and a second. With nothing in flight it waits for nothing, and a run in the runner's own process is unchanged. The end commit's own wait for the ledger stays as before.
