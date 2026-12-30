---
packages: @parcha/agentrun-computer
kind: feature
---
Computerd's menu on a Mac has Stop the Agent. It ends the step and the commands under way, and the programs they left running, and tells the server with `4410`, which stops the run that holds the Mac. A program that launchd or `open` started for an agent goes on: it is not Computerd's to find. The programs end the same way when the Mac was removed at the server. A Stop pressed while the line is down is told at the next contact, before anything else is answered. It holds after a restart too, until the person chooses Allow Agents Again.
