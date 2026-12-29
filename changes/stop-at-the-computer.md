---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
A paired computer's driver can tell the server that the person at the computer pressed Stop: it closes its attach socket with the new code `4410`. The server then stops the run that holds the computer, as a Stop on the run's page does, on whichever server or runner the run is, and the agent takes no step after it. Pressed while the line is down, it is told at the driver's next dial. A driver that does not send the code works as before.
