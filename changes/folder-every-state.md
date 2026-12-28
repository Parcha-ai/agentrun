---
packages: @parcha/agentrun-computer
kind: fix
---
EXPERIMENTAL: before a pane's folder on a workspace disk is handed over, the provider is asked for every state of the computers that recorded it. A computer that is still being deleted or still starting now keeps its folder, as a running or paused one does; one being deleted is waited for, for up to 20 seconds. A computer that ended or failed is deleted first and then asked for again, so its record never keeps the folder. A read that fails keeps the folder held. The refusal names the computer and its state. What `list()` answers is unchanged.
