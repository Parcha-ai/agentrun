---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A computer a run made, of a provider whose machines dial the server, finds its server again at most 10 s after the server is back. It waited up to a minute between two dials, so a run could give it up (after 90 s) although the server had been back for a while. The server names the wait in its answer to the machine's dial (`Agentrun-Redial-Max`), and one dial takes no longer than that either. Paired computers, and a machine or a server of an earlier version, wait as before.
