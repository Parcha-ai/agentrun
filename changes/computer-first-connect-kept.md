---
packages: @parcha/agentrun-computer
kind: feature
---
A hosted computer's first connect after its create answers the connection create opened and checked from inside, with no read of the machine, no new bridge and no new hello. That connection is bound to the computer's machine id and name, shared with network none's tripwire probe, and closed once the caller and the probe are done with it, or when the computer is released or deleted. A dial machine's connection is the hub's socket, so it stays as before. Create's inside check sends the daemon's own reads (its status, working directory and binary) and the network gate's probe together. Under open or a list it tries the outside addresses and the relay only once all four have passed, and reads the egress proxy's policy beside them. Each read keeps its own refusal, in its own words.
