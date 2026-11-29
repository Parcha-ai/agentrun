---
packages: @parcha/agentrun-serve
kind: fix
---
A server or runner stopped by SIGTERM or SIGINT now says so in its log. It writes one line when the first stop signal arrives, naming the signal, the runs it is draining and how long it may take, for example `SIGTERM: stopping, draining 2 runs for up to 45 s`, or `SIGTERM: stopping, no runs to drain`. Before, a stop that drained and exited 0, such as a platform's node drain or redeploy, left nothing in the log. A signal that arrives while the server is still starting gets the same line once the stop begins. A repeat signal within a second is still the same stop and says nothing more. The runner process writes the same line with its `agentrun-serve runner:` prefix. The existing lines and exit codes are unchanged.
