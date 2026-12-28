---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
The last sync of a run's synced folder may take up to 20 minutes while it still gets further (45 seconds before). One that stands still for 15 seconds ends as before.
