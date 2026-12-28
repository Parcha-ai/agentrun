---
packages: @parcha/agentrun-serve
kind: fix
---
Reading a working run with many web searches and fetches stays quick while the server's short-lived tokens come and go: a web result that nothing was cut of is no longer checked again for a token made after it was read, or for one that is gone.
