---
packages: @parcha/agentrun-serve
kind: fix
---
A stop of a run that waits for a new model key is now kept: it answers `stopped: true` and the run reads `stopped`. After a stop, a message to the run continues it; a trigger's event does not. An event to any run a person stopped is now refused in words (a host's delivery: 409 `not_continuable`, not to be retried, and its firing is settled skipped; an install's own event: skipped), where it answered 500 before. While old and new servers run side by side during a release, an old one still reads such a run as waiting for its key. If nobody ever comes, nothing in the server ends a run that waits for a key: its turn has ended, no runner works on it and the computer made for it is let go as at any other end, and it stays until a message, a cancel or its deletion.
