---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
A run on Codex no longer fails when its runner is stopped while one of the model's scripts runs. Some platforms send the stop signal to every process of a machine, not only to the runner. The runner then has its drain to let the turn finish, but Codex's code-mode host (`codex-code-mode-host`) ended on the signal, and the run failed with "codex-code-mode-host did not run the model's script: ... gRPC code-mode session closed". The host now starts with SIGTERM, SIGINT and SIGHUP blocked, as Codex itself already did: the script and the turn finish within the drain. It still ends when its Codex does.

This holds where the script jail is required (`AGENTRUN_SCRIPT_JAIL=required`), which starts the host: `agentrun-jail exec` takes a new flag, `--hold-stops`, that only the Codex wrapper passes. With the jail off, the host runs as Codex starts it, and a stop still ends it. `CODE_MODE_HOST_WRAPPER_SHA256` changed, so an image that bakes Codex needs this release's wrapper and jail together, and a server installs a first-use Codex again, with the jail off too: an install that holds another release's wrapper counts as not whole.
