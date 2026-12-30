---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
The first save of a large new folder, such as a cloned repository or an installed dependency tree, reads up to four of its directories at once, so it ends sooner where each read of the computer takes long.
