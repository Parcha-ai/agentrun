---
packages: @parcha/agentrun-serve
kind: fix
---
Starting a run with a long input holds the server's event loop for about half as long. A non-workflow run's start no longer redacts its whole input for a title it never reads: only a workflow's title is made of the input read whole. A run's view now scans each string of its input for secrets once, not twice: what the run holds of the person's words and whether its input is shown read the same count of the same string. A 972,804-character question took 3.1 s to start locally and now takes 1.7 s, and the longest hold dropped from 1.4 s to 0.8 s. Everything served is redacted exactly as before.
