---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL, behind `AGENTRUN_EXPERIMENTAL_CODEX_TUI=1` on the server: every pane's CLI (Codex's app-server, pi, Claude Code, agy) now runs in a jail of its own on the runner, made by bubblewrap in an unprivileged user namespace.
- The jail sees `/usr`, the few `/etc` files a program needs, the CLI's install and the server's code, all read-only, and the pane's home and working folder, writable. It has its own `/proc`, so the runner's processes and their environments are out of reach, and its environment is the driver's allowlist alone. Before, a CLI ran as the runner's user: a Claude Code `@` mention of a runner file, or of `/proc/<runner pid>/environ`, sent that file's text to the model.
- The network is still the runner's (see packages/serve/README.md, "Panes"): network isolation is a tracked follow-up.
- A stop's SIGTERM goes to the jailed CLI, so it ends as it did before the jail.
- The server's image installs bubblewrap. CI's new `pane-jail` job runs the jail test inside that image.
- Failure behavior: there is no switch to turn the jail off. A runner where the jail can't start (no `bwrap`, or no unprivileged user namespaces) refuses every pane with error code `pane_isolation_unavailable`, in bubblewrap's words, and runs no pane CLI. The check runs once per runner process and again after a refusal.
