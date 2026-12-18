---
packages: @parcha/agentrun-serve, @parcha/agentrun-workflow-ui
kind: fix
---
A paused workflow run's elapsed clock in the run graph now keeps counting, matching the server's elapsed total, which counts the pause. Before, the clock stopped on pause and jumped forward at each read. The "Last read … ago" line now also shows while a run is paused, so a server that stops answering a paused run is visible. A run that has ended still shows its final total. Demo mode's paused runs now count the pause too.
