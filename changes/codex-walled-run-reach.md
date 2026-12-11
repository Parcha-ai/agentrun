---
packages: @parcha/agentrun-harness-codex
kind: fix
---
With the code-mode host's jail required, a Codex code-mode model now runs on a runner that walls each run in a namespace of its own: a tmpfs `/` of the run's uid, remounted read-only, with every capability dropped and `no_new_privs` set. Before, the check that the run user can't change Codex, its host's wrapper, the real host or the jail refused any entry the run user owned. It refused such a run's own `/`, so every code-mode session there was refused while classic models ran. An entry the run user owns now passes only when every mount of its file system in the run's namespace is read-only, and the run's process holds no capability and has `no_new_privs`: it can't rename, change or remount it. An entry it can write, or one on any read-write mount, is refused as before.
