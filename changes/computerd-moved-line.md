---
packages: @parcha/agentrun-computer
kind: fix
---
Computerd on a Mac dials again within a second when the server moves its line to a run or back (`4411`), and its window goes on saying "Connected" meanwhile. If the line isn't back after five seconds, it says that it isn't connected. More than ten moves within a minute wait like any other end of the line, until one has stood for a minute. The minute counts from the moment the line opens.
