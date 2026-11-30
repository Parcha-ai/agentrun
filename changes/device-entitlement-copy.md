---
packages: @parcha/agentrun
kind: feature
---
`agentrun login` says why a hosted server refused a sign-in with `device_entitlement_required` (or `entitlement_required`), from the authorization endpoint or the poll: the workspace needs a verified phone and a claimed offer, or funds, to sign in for API use, and the console to do that in (the console the code is approved at, else AgentRun cloud's console for cloud, else the server's own address). It exits 4 and writes nothing, as for a denied sign-in. A request refused with the code `entitlement_required` keeps the server's answer first and adds one line saying the same, with that server's console; `agentrun login` checking a pasted token says it in place of the line about scopes. The Python connector's `--device-auth` reports the code as `device_entitlement_required` with the same advice.
