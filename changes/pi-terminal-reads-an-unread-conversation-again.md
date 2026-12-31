---
packages: @parcha/agentrun
kind: fix
---
When `agentrun pi` is told that the run's conversation could not be read, it now attaches again by itself and keeps what is on the screen. Only after three more tries does it say so.
