---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A sandbox on Archil whose folder helper does not answer in time while the sandbox starts is no longer refused as "not exclusive". It fails with the new code `not_ready`, never counts as held, and is deleted; once it is proven gone the run tries again on a new sandbox, within the start's limits. A run that still gets none says the sandbox did not get ready in time and that a new run is needed, not that the provider refused it.
