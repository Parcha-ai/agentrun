---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose last save failed when its runner stops keeps its computer for the next runner, as one whose save was still running does. The next runner copies the run's folder again, whole, before the run goes on.
