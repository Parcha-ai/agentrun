---
packages: @parcha/agentrun-serve
kind: fix
---
A timeline read that takes the rows the render memo kept no longer reads the run's media jobs again: they are read once a render and kept with its rows.
