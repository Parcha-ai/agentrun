---
packages: @parcha/agentrun-serve
kind: feature
---
With `AGENTRUN_WORKSPACE_DISK_DELETE_AGENT_FOLDERS=1` on the server, deleting an agent also removes its workspace folder from the workspace disk: `agents/<agent>` on the disk of the agent's workspace, and on any workspace disk one of its runs used. While a computer still holds the folder, or the disk can't be reached, `DELETE /v2/agents/{agent_id}` answers 503 with `retry_after_ms`, the agent stays and starts no run, and the next `DELETE` finishes it. After a 503, part of the agent's folder can already be gone: what the computer holds is whole, and the next `DELETE` removes the rest. On a server that has a workspace disk, while Archil is turned off no agent can be deleted. Deleting one run leaves its agent's folder. The setting is off by default: the agent is deleted as before, its folder stays, and the log names the folder's agent and disk.
