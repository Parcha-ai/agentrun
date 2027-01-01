---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
When a sandbox loses its exclusive folder mount but the disk still answers, the next tool call gets a replacement after the old sandbox is deleted. The timeline and `folder_sync_failed` warn that files written since the last successful save may be missing, even if the replacement saves its changes. A later turn’s failed save shows its own warning until it lands, when the earlier warning returns.
