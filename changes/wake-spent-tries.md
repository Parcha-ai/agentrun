---
packages: @parcha/agentrun-serve
kind: fix
---
A wake that was tried in vain no longer ends its schedule. A host behind the launch hook that has no try left for a run's own wake answers `"wake": "rest"` with `"tries_spent": true`: that time is over and said as missed, and the wake's next time is handed as a first try. A wake whose time before was tried in vain too is turned off once nothing has reached its run for seven days. A `rest` without `tries_spent` turns the wake off, as before.
