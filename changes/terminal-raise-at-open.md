---
packages: @parcha/agentrun-serve
kind: fix
---
A raised limit sent to a parked terminal is taken by the opening it causes, before the terminal's first model request. It used to be put off to the opening after, so the terminal opened under the old limit.
