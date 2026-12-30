---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
After many files are written at once, such as by a clone or an install, the save that follows compares them inside the computer and reads again only those that differ, so it no longer brings every file a second time.
