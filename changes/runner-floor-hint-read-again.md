---
packages: @parcha/agentrun-serve
kind: fix
---
A runner on a SQLite store now stops within about two seconds of a later server's upgrade of that store. Its read could come a moment before the upgrade was visible, and the runner then went on until its next regular read, up to ten seconds later. It now reads once more a second after the first read.
