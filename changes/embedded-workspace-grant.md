---
packages: @parcha/agentrun-serve
kind: feature
---
An operator can set `AGENTRUN_EMBEDDED_GRANT` on the server and runner to let one workspace use one paired embedded device in agent runs. Use the same reservation on both processes. Missing or invalid settings grant nothing. Removing a pairing blocks new starts and claims. To pair again, reserve a new device ID.
