---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
The computer janitor recovers machines marked for this server on supported vendor-lifetime providers. It confirms that the run is still terminal and unclaimed before deleting a machine at or below the run's final epoch.
