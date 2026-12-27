---
packages: @parcha/agentrun-serve
kind: fix
---
A steer that throws at once is handled as one whose promise fails: on a harness whose record the runner keeps, the message is refused with `the steer was not placed: …` instead of being tried again. A parking run keeps it for its resume, and a resumed turn places it again as the turn ends. When an OpenCode conversation's summary comes back cut or empty, the error now says the turn ends there, not the run.
