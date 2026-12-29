---
packages: @parcha/agentrun-serve
kind: fix
---
After a server secret changes, or an upgrade adds a field to the list's items, the server now rebuilds the runs' listings by itself in the background, newest first, so a runs list no longer waits for each old run the first time someone lists it. It logs `run_listing_renewed` with counts when it is done.
