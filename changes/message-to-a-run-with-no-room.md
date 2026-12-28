---
packages: @parcha/agentrun-serve
kind: fix
---
A message to a completed or stopped run is refused at once, 409 `agent_not_runnable` with the reason, when this server's memory never holds a run of its harness, as the start of such a run already is. Nothing is written, so the same message can be sent again once there is room. Before, the message was taken and the run then failed. A run that is still open takes its messages as before.
