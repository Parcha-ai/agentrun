---
packages: @parcha/agentrun-serve
kind: fix
---
A result check that finds every check slot full now waits for one inside its 30 seconds instead of ending as `busy` at once, so reading several pages at once no longer leaves results unjudged or, in `gate`, withheld.
  In `shadow` a process now runs up to 32 checks behind their deliveries (it was 8), and a check the host answers `check_unavailable` is asked once more.
