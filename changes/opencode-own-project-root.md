---
packages: @parcha/agentrun-serve
kind: fix
---
An OpenCode run no longer loads config or plugins from any folder above its working directory. The pinned OpenCode read `.opencode/` and `opencode.json` from every folder up to its project root, `/` when there is no git repository, and imported the plugins they named into its own process, whatever its project-config switch said. Each drive now lays an empty git repository at its working directory, checks with git that the folder is that repository's top, and removes the repository when the drive ends. An OpenCode run now needs git on `PATH`, and refuses to start in a working directory that already holds a `.git` of its own.
