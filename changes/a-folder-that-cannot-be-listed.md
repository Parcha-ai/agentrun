---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A folder in a run's folder that can't be listed, and of which nothing is saved, is left out of a save and named, with what to do. Everything else is saved. Where something of it is saved, the save fails.
