---
packages: @parcha/agentrun-serve
kind: fix
---
An Archil exec now carries a small stdin (1 KiB at most), such as the GitHub token header for a clone, checkout or push, in its own command line. It is decoded into the exec container's private temporary folder and is never written to the disk. A larger stdin is still staged in the exec's spill folder.
