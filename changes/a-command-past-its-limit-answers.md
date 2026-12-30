---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
A command that passes its time limit in a computer now answers within about ten seconds of the limit in a mounted folder too, as it did in a copied one, with everything it wrote. It answers so whether or not the computer has said that the command ended, or that its files were saved, and the answer says which of the two is not confirmed. A command that ended by itself within its limit, while its files are still being saved past it, answers with its own exit code.
