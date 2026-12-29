---
packages: @parcha/agentrun-serve
kind: fix
---
A paused run's timeline line for its kept computer now reads "The sandbox is kept for up to 10 minutes while the run waits." (desktop and phone alike), so it stays true when the run is ended early or has nothing for anyone to decide. A client that matches the old words should match both: earlier runs keep them.
