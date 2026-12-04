---
packages: @parcha/agentrun-serve
kind: fix
---
A refusal the runner writes for a row its loop took earlier (a replayed dispatch the loop refuses later) is no longer lost when the runner's process was held past its lease. It now waits for the late renew the runner sends then, as the run's commits do, and a refusal the store refused on the lease that ran out is written again under the claim that renew keeps. Before, it was dropped: nothing written, no `refused` event, and the row was not asked again under that claim.
