---
packages: @parcha/agentrun-kernel
kind: fix
---
A drive now folds each append into its session state instead of refolding the whole log, so an effect costs the records it writes rather than every record the session holds.
Each append copied the session's records and folded all of them again, so a call's CPU grew with the session's length: in a code-mode script of 1000 nested calls, the fold was about half of the host process's CPU (about 15 ms per call by the end). With the fold kept open, the same script uses about 5 ms of host CPU per call. `foldSession` gives the same state as before; `refresh` still folds the whole log.
A drive's `state()` is now one object updated in place by each append (as its doc comment says), not a fresh snapshot per append; read what you need from it before an await.
