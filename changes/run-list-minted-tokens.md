---
packages: @parcha/agentrun-serve
kind: fix
---
A GitHub token the server mints, or is given for a run, no longer makes the next runs list slow. The server keeps each run's list entry ready and builds it again when the secrets it hides change, and a new token counted as such a change: the next `GET /runs` built every run of its page again, one after another. A token made or expired now leaves the entries as they are, and each is still hidden from every list. A lasting secret saved or removed still has them built again.
