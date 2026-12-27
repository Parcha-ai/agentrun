---
packages: @parcha/agentrun-serve
kind: fix
---
A Pi run request refused at the run's spend cap (`spend_cap_reached` from the model proxy) now reaches attached Pi terminal clients in plain words ("The run reached its spend cap, so this request was not sent.") instead of the proxy's raw JSON, both in history and live. The stored record, the timeline and every other error are unchanged.
