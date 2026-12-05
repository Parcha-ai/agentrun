---
packages: @parcha/agentrun-serve
kind: fix
---
A runner whose kernel refuses the subreaper shim's prctl (a seccomp policy) no longer fails every process-isolated run at its start: it tries the shim once at its start against `/bin/true`, and on a refusal says so on its log, in the shim's words, and starts its runs without it. `PERL5OPT`, `PERL5LIB` and `PERLLIB` in the runner's environment no longer reach the shim's perl (a module it cannot load stopped every run's start): the shim gets them under other names and gives them back, unchanged, to the run's program. At a run's own end, every process under its process is killed while that process is still alive, so a daemon the run started (its parent and group leader gone) is killed with the run instead of being left to init.
