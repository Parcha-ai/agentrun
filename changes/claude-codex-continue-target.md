---
packages: @parcha/agentrun
kind: fix
---
When `agentrun claude` or `agentrun codex` was started with `--base-url` or `--data`, the "To continue it later" line it prints at exit now names that server too. Before, the command it suggested went to the default server instead of the run's.
