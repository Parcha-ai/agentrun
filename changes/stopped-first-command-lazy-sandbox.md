---
packages: @parcha/agentrun-serve
kind: fix
---
A command stopped while a lazy sandbox is still being created no longer waits for the sandbox start to finish: `lazyAttached`'s `exec` now rejects with the signal's reason right away, sends no `process.start` to the sandbox once it comes up, and starts no sandbox at all when the signal was already aborted. The underlying sandbox start continues for any other waiting or later command, and if it later fails it ends the run once with no unhandled rejection.
