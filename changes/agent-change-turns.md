---
packages: @parcha/agentrun-serve
kind: fix
---
Groundwork for several servers on one store, where one server serves at a time today: a delete of an agent or a run, and a write to an agent (its definition, home files or learning), now take the agent's turn in the store, so those sent to different servers go one at a time. A write sent while another server deletes the agent waits, then finds it gone and writes nothing. A turn a killed server left ends within 20 seconds. A change that waits 30 seconds for another server's is answered 503 `unavailable`, with nothing changed. Messages to a run take no turn and are no slower.
