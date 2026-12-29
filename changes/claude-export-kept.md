---
packages: @parcha/agentrun
kind: fix
---
A file saved with `/export` in `agentrun claude` is kept after you leave: it is copied to the folder you started the command in (under `name-2.ext` and so on when the name is taken, never over your file), and the closing words name it. When the copy fails, the words say where the file still is.
