---
packages: repo
kind: ci
---
The tests that need an address nothing answers no longer bind a port, let it go and connect to it afterwards. On a shared runner a server of a test running beside them could be given that port in between and answer, and the merge queue then failed a pull request for nothing it changed (`agentrun whoami` read a 403 and exited 4, not 3). They now use a port held by a connection of the test's own until it ends: no socket listens there, so a connection is refused, and every listen on it fails with `EADDRINUSE`. This covers `cli-whoami`, `cli-refusal-words` and `start-retry` in `@parcha/agentrun`, and the unreachable case in `@parcha/agentrun-client`'s `rules` tests.
