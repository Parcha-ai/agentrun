---
packages: @parcha/agentrun-serve
kind: feature
---
A runner that can't start a run's computer with the connector the server serves hands the run to a runner that can. That runner takes the run at once and goes on with its turn; a command that waited for the computer is answered as interrupted and is not run again by itself. The run waits up to 12 minutes for such a runner, and a stop or a cancel sent meanwhile ends it at once. When none takes it, it ends in the words of its computer's refused start. A runner hands a run on once for each connector version.
