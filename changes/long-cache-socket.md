---
packages: @parcha/agentrun
kind: fix
---
`agentrun codex` and `agentrun grok` start when the path of your home or cache folder is long. Each listens on a Unix socket in its folder under `~/.cache/agentrun` (or `XDG_CACHE_HOME`), and a system takes a socket's path only up to about 100 bytes: with a longer one `agentrun codex` ended in a stack trace and left the run it had just started, and `agentrun grok` said `listen EINVAL` and cancelled its run. The socket now goes into a short folder of your own under `/tmp` when its path would be too long, removed with the rest as the command ends. Everything else stays in the cache folder, and a shorter path changes nothing.
