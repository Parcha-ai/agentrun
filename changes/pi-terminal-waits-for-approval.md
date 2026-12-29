---
packages: @parcha/agentrun
kind: fix
---
`agentrun pi` stays open while its run waits for a person. A tool call that needs an approval used to end the terminal with "Attaching a terminal to this run was refused (404)". Its footer now says which tool waits for your approval in the console, and the terminal attaches again by itself once the run goes on. A run paused at its cap ends the terminal with the command that raises the cap, and a run that ended is said as ended.
