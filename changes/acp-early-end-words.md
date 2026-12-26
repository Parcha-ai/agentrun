---
packages: @parcha/agentrun-harness-acp
kind: fix
---
An ACP agent that ends by itself before anything was asked of its model fails the turn in plain words: "<name> stopped by itself before it could start. Nothing was sent to the model. Try again." The log has the code (`ACP_AGENT_EXITED`), how the process ended and what it said last. Where a request was asked, or may have been by an earlier process of the same turn, or requests are not counted, or the program could not be run at all, the failure names what is known, as before.
