---
packages: @parcha/agentrun-serve
kind: feature
---
A message to a run takes an empty `mcp_auth` (`{}`) and an empty `onepassword_token` (`""`): each leaves the run with none of that set from its next claim on, and a field left out keeps what the run holds. The value it replaced is still cut from what the run shows. On a start, an empty value is the same as leaving the field out. `capabilities.features.empty_run_secrets` says the server takes both. Any other short token, `null`, a wrong type and more than 8 servers are refused as before (422), and so is an empty `model_key` or an empty value in `keys`.
