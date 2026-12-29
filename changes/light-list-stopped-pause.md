---
packages: @parcha/agentrun-serve
kind: fix
---
A run paused with nothing to do leaves the `light` run list as soon as a person stops it. It was listed as working until a runner took the run to end it.
