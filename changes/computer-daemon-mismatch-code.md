---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: breaking
---
A dial machine whose fetched daemon is not the one the runner's release expects (the runner and the server that serves the daemon on different releases, as mid-rollout) fails create with the new code `daemon_mismatch`, not `refused`. A program that switches over `ComputerErrorCode`, or treats this failure as `refused`, handles `daemon_mismatch` too: like `no_daemon`, it is never the vendor's doing and no retry clears it. A run whose computer fails this way now ends saying the server's parts are on different releases and that starting it again won't help until they're on one, where before it said the provider refused the sandbox and to try again, which failed the same way. The runner's log line keeps both sha256s.
