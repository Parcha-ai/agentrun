---
packages: @parcha/agentrun-serve
kind: fix
---
A Pi run request refused at the run's cap (`spend_cap_reached` from the model proxy) now reaches attached Pi terminal clients in the same plain words the other terminals say (`capSaid`: "Paused at the run's cap." when out of budget, and "The run's cap stopped this request." otherwise) instead of the proxy's raw JSON, both in history and live. The stored record, the timeline and every other error are unchanged.
