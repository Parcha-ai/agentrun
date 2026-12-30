---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
In a computer with a copied folder, a command that writes a large file answers without waiting for a copy of it made while it was being written. The save made as a command starts leaves such a file to the save at the command's end, and to one a minute later where the command goes on. Until then the saved copy keeps the version it had.
