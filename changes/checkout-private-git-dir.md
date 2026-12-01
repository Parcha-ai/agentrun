---
packages: @parcha/agentrun-serve
kind: fix
---
A pull request's or a repository's checkout now runs its checkout, `ls-tree` and `rev-parse` on its private repository (`--git-dir` in the machine's own `/tmp`) before it moves the repository's `.git` into the run's `repo/` folder, and no git runs after the move. Before, those git calls ran in `repo/` after the move. A filter driver that another writer of the run's folder (a computer sharing it in Mode 2) put in `repo/.git/config`, with `* filter=evil` in `repo/.git/info/attributes`, then ran at the checkout. `core.attributesFile` and the script's `-c` pins cover neither file.
