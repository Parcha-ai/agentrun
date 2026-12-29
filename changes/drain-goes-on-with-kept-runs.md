---
packages: @parcha/agentrun-serve
kind: fix
---
A run answered while its runner is stopping goes on, on the same computer, while that runner still has time. Before, it waited until that runner was gone or the time to keep its computer had passed, and then went on on a new one.
