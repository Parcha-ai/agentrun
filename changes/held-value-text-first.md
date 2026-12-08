---
packages: @parcha/agentrun-serve
kind: fix
---
Hiding a run's held values in a text it serves takes about a third to a quarter of the server's main thread time it took, for a text that holds none of them: 512 KiB of JSON with five held values takes about 85 ms, where it took about 240, and 400 rows of 1.5 KB about 80 ms, where they took about 190. The whole-text check now reads each view's characters alone first, and works out which of them a cut covers only where that finds something. What is cut and what is withheld is unchanged. A text with a terminal control in it (colored command output) gains little.
