---
packages: repo
kind: ci
---
A serve test now covers a runner killed while its run's saved browser sign-in can't be read. The next runner must not open the run again: the run ends failed with the reason that names the sign-in, and its read, its timeline and its files serve nothing the sign-in held. The earlier tests stopped the server in order and did not read the run's files.
