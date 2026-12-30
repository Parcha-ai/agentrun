---
packages: @parcha/agentrun-computer
kind: feature
---
Computerd on a Mac asks whose computer it becomes before it is added. With a code that belongs to one person it shows the account and the workspace, as the server names them, and only a yes adds the Mac. A server that is not AgentRun's own is named first, and one that doesn't say whose computer it becomes is said to be so. `computerd pair` asks the same in the terminal, so a script that pairs a Mac with a server of its own now needs `--yes`. The window goes on showing whom the Mac works for.
