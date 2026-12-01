---
packages: @parcha/agentrun-serve
kind: fix
---
The image's `node`, `sh` (dash) and `tini` are now root's and mode 0711: their user may execute them but not read them. The kernel starts such a program with `fs.suid_dumpable` as its dumpable flag, so at 0 or 2 no other process of the same uid can open its `/proc` environment, descriptors, maps or memory, at any `ptrace_scope`. This covers the server, its runner, each run's process, the launcher and PID 1. A run's own tool can no longer read the run's keys from its run's process, and a program of the server's user can no longer read the server's. The build runs `docker/dumpable-check.mjs` as `node` and fails unless each of the three refuses it.

`docker/image-custody.sh` now also fails when a program a run starts reads its run's process, or when the server's user reads another of its processes. Its scan for secrets in every process now runs as root with `CAP_SYS_PTRACE` (`docker exec --privileged`), the one reader left that can read them.

No other program holds a secret or the pipe that carries one on its way to the server and its runner. The launcher runs `rm` and `rmdir` with its pipe closed and execs the server itself, with no `env`. `docker/start.sh` reads, sorts and writes the secrets with node (`docker/secrets-hand.mjs`) where it used `head`, `base64`, `wc` and `grep`, finds its own directory without `dirname`, and runs `mktemp`, `mkfifo`, `rm`, `rmdir`, `id` and `stat` with no secret pipe open. Each of those programs is readable, so another process of the server's user could open `/proc/<pid>/fd/N` of one while it ran and read the secrets from the pipe.

Where its `sh` is one its user can't read (the image's), the launcher refuses to start unless `fs.suid_dumpable` is 0 or 2. At 1 the kernel starts the image's programs dumpable, and the 0711 modes protect nothing.

The build's `dumpable-check.mjs` now also requires each program to refuse its threads' environments, fdinfo, cwd, root, exe and io, and opening one of its descriptors. A new `docker/exec-window-check.mjs`, also run as `node` in the build, runs the launcher's chain (launcher, tini, node) with every secret set to a canary and fails if any process of it gives one up, through any fork or exec.
