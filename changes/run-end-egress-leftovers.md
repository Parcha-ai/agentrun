---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
A run's end now removes the Docker egress proxy and volume of every earlier claim whose create was cut off before its computer ran, whichever way the run ends: completed, failed, cancelled with or without a loop, failed after losing its runner too often, or completed after a lost lease. Before, such a proxy of epoch 2 or later could stay up long after the run ended, and the end of a run that never got past its first claim did not look at all. Only containers and volumes that carry the run's own label and an epoch below the ending claim are removed, and never a proxy whose computer is still there. A sweep that fails leaves the end's release incomplete, and the run's end asks again until its bound and says so in the runner's log. A computer whose `docker run` lands after its parts were swept gets a volume from Docker with no labels for its egress mount. Deleting that computer now removes that volume too.
- `releaseOlder` returns `leftovers`, the names of what it swept. `ComputerProvider.sweepLeftovers` takes `claimsBelow`, which is refused unless `labels` names one run.
