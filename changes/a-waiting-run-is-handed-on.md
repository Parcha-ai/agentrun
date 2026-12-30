---
packages: @parcha/agentrun-serve
kind: fix
---
A run that waits for its paused computer is handed to the next runner as soon as its own runner stops, and waits there for the same computer. The computer stays kept for at least ten minutes from that hand-over.
