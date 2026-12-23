---
packages: @parcha/agentrun-serve
kind: fix
---
With two servers on one store, a run's timeline no longer skips rows when a reader's next request reaches the other server. A timeline cursor (`after`, or an SSE `Last-Event-ID`) counts the changes the server that sent it saw, and another server read it as its own whenever it fell inside that server's numbers, so rows that reader never got were left out. A server now recognizes its own cursors and answers any other with the whole timeline and `reset: true`, as it does after a restart. Cursors are still integers of the same size, to pass back as given.
