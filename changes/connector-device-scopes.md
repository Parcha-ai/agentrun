---
packages: repo
kind: feature
---
The Python connector's device sign-in (`agentrun-connector connect --device-auth`) now accepts a server whose device metadata grants `runs:read runs:write`, as well as one that still grants the names from before the rename. Any other scope set is still refused as `device_invalid_response` before a device code is asked for. Nothing changes for a user. A connector with this change keeps signing in after the hosted server switches to the `runs:*` names.
