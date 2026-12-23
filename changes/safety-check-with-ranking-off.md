---
packages: @parcha/agentrun-serve
kind: fix
---
Turning Jev off no longer turns the safety check off. An agent's `jev: "off"` and `AGENTRUN_WEB_JEV_OFF=1` now turn off ranking and picking only; where a page guard or result guard is on, it checks what the run reads, billed to no run. Before, with `AGENTRUN_PAGE_GUARD=gate`, such a run had no judge and every page was withheld.
- Under `AGENTRUN_WEB_JEV_OFF=1`, an unset `AGENTRUN_PAGE_GUARD` is now `off` rather than `shadow`, and Jev is asked about MCP results only where `AGENTRUN_RESULT_GUARD` is set. A guard that is set always applies.
- To send TypeSafe nothing of a web read or an MCP result: set `AGENTRUN_WEB_JEV_OFF=1` and set neither `AGENTRUN_PAGE_GUARD` nor `AGENTRUN_RESULT_GUARD`. A workflow's own Jev decision nodes still ask it.
- Set the switch on every runner host too, or that host's page guard default (`shadow`) sends page text.
- With no judge (no TypeSafe key for the check), nothing changes: `gate` withholds, `shadow` and `warn` deliver unchecked.
- A run on a host's own model login (`model_access`) with Jev off now has its reads checked on the server's key where a guard is on (`shadow` is the default). Set the guard to `off` to send nothing. The run is handed no TypeSafe key: the runner makes its checks. With Jev on, such runs are refused as before. On TypeSafe's key with the page guard off, such a run's MCP results are not held to `AGENTRUN_JEV_OPERATOR_RUN_USD`: a saved key checks them without a ceiling, and with the key in the environment alone Jev does not check them.
- `AGENTRUN_JEV_OPERATOR_RUN_USD` holds the checks of the operator routes and of host-login runs. It does not hold a normal run's checks on a server's own TypeSafe key, with Jev on or off: `0` does not stop them, turning the guard off does.
- `GET /capabilities` `result_guard.injection` and the startup log name the judge MCP results get, by the result guard's own rule, not the page guard's mode.
