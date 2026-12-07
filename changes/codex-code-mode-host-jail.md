---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: feature
---
Codex's code-mode host (`codex-code-mode-host`, where a code-mode model's scripts run) now runs under `agentrun-jail` when the script jail is required (`AGENTRUN_SCRIPT_JAIL=required`). Codex has no setting that names its host: it runs `codex-resources/codex-code-mode-host` in its package first. The server now writes a wrapper there when it installs Codex, and the image writes it when it bakes Codex. The wrapper runs the package's real host with no environment (the provider key no longer reaches it) and with no_new_privs. Landlock lets it read only the host. It gets the script seccomp filter, with no socket of any kind and one AF_UNIX socketpair allowed, and the jail's limits. The adapter checks the wrapper byte for byte against a pin of its own (`CODE_MODE_HOST_WRAPPER_SHA256`), and the real host beside it against `CODE_MODE_HOST_SHA256`.

With the jail required, a session on a code-mode model opens only when the wrapper is in place and the jail binary is there. Otherwise it is refused, and nothing runs. A classic model's session still opens. With the jail off, the host runs as Codex starts it, and the adapter logs that once. On a server with the jail required, a first-use Codex install made before this change counts as not whole until the server installs it again. `codexAdapter` takes `codeModeHostJail` to set this, which defaults to the process's own `AGENTRUN_SCRIPT_JAIL`. The package exports the wrapper and its install as `@parcha/agentrun-harness-codex/host-jail`.

`agentrun-jail exec` and `probe` take two new flags, which only the wrapper passes:
- `--group-leader-ok` runs a program that its caller started as its own process-group leader. Codex starts its host that way, and setsid answers EPERM there. The program then stays in its caller's session, and only with no controlling terminal. Its filter also refuses TIOCSTI and TIOCLINUX.
- `--unix-pairs` lets the filter make an AF_UNIX socketpair, and nothing else of sockets.

`--memory` now goes up to 2 TiB. The host's V8 reserves about 1.35 TiB that it never touches, so the wrapper passes `--memory` 2 TiB and `--data` 4 GiB. The defaults are unchanged. The host lives as long as Codex does and starts threads as it needs them, while RLIMIT_NPROC counts every task of its uid, so the wrapper passes `--threads` 65536, the most the jail allows. Its filter refuses any clone that is not a thread.
