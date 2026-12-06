---
packages: @parcha/agentrun-serve
kind: fix
---
The node drawer beside a workflow run's graph no longer calls a held run's begun work working. When the run is paused or parked at its cost cap, the node or map item it stopped in reads "held" rather than "working", the map's count reads Held, and "In flight" and "Asking now" give way to a line saying the run is held. The graph already drew these held.
