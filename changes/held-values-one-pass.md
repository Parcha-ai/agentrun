---
packages: @parcha/agentrun-serve
kind: fix
---
Hiding a run's held values in a text takes about as long with 300 of them as with five: 512 KiB of JSON about 80 ms, where 300 took about 420 and 100 about 190. The matcher looked for each form of each value (about ten a value) in a search of its own; 24 forms or more are now looked for together, in one read of the text, and only those that may stand in it are then searched for. What is cut and what is withheld is unchanged.
