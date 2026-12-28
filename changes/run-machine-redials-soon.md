---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A computer a run made, of a provider whose machines dial the server, finds its server again at most 10 s after the server is back. It waited up to a minute between two dials, so a run could give it up (after 90 s) although the server had been back for a while. The server names the wait in its answer to the machine's dial (`Agentrun-Redial-Max`), and one dial takes no longer than that either. Paired computers, and a machine or a server of an earlier version, wait as before.

An update that brings the server up before its runners no longer ends the runs started or continued in between. The computer of such a run, where its provider's machines dial the server, runs the daemon its runner names, and the new server does not hold an earlier runner's. A run like that, started or sent a message while an earlier runner is there, now waits for a runner of the server's version: the first one up takes it at once, with its messages in order. It waits 12 minutes at most, counted from the first moment, and after that any runner may take it, as before. Nothing runs and nothing is charged while it waits, its status says it waits for a runner, and a stop, a cancel or a raise lands as on any waiting run. Runs on other computers do not wait, and neither does anything where the server and its runners are of one version.
