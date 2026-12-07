---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
The computer janitor recovers machines left by terminal runs on providers that can list computers across runs. It confirms that the run is still terminal and unclaimed before deleting a machine at or below the run's final epoch.
