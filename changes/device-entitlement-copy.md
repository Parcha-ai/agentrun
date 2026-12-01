---
packages: @parcha/agentrun
kind: feature
---
A request a hosted server refuses because the workspace has neither a verified phone with a claimed offer nor funds (403 `forbidden` with `details.reason` `entitlement_required`) keeps the server's answer first and adds one line: the workspace needs a verified phone and a claimed offer, or funds, to use the API, and the console to do that in (AgentRun cloud's console for cloud, else the server's own address). `agentrun login` checking a pasted token says it in place of the line about scopes. The exit code is unchanged (4).
