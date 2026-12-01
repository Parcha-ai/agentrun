---
packages: @parcha/agentrun-serve
kind: fix
---
The image's `node`, `sh` (dash) and `tini` are now root's and mode 0711: their user may execute them but not read them. The kernel starts such a program non-dumpable, so no other process of the same uid can open its `/proc` environment, descriptors, maps or memory, at any `ptrace_scope`. This covers the server, its runner, each run's process, the launcher and PID 1. A run's own tool can no longer read the run's keys from its run's process, and a program of the server's user can no longer read the server's. The build runs `docker/dumpable-check.mjs` as `node` and fails unless each of the three refuses it.

`docker/image-custody.sh` now also fails when a program a run starts reads its run's process, or when the server's user reads another of its processes. Its scan for secrets in every process now runs as root with `CAP_SYS_PTRACE` (`docker exec --privileged`), the one reader left that can read them.
