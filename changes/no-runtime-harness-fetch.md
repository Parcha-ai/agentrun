---
packages: @parcha/agentrun-serve
kind: breaking
---
An API-only server (`AGENTRUN_API_ONLY=1`) no longer fetches anything from npm at run time. Claude Code and Codex run only from installs that are built into its image, and OpenCode is off. On any other server, nothing changes.
To keep Claude Code and Codex on an API-only server, build the image with `--build-arg AGENTRUN_BAKE_HARNESSES=claude-agent,codex`. The build installs each harness with the same `npm ci` a first use runs: from the lock serve ships, at its adapter's pin, with every package checked against its sha512. The build puts the installs in `/opt/harnesses` and seals each one with a digest of its files and of the lock it came from. The server links an install in on first use only when its files and lock still match that seal and nobody but root or the server's user can write to it or to any folder above it. It checks again at every run's claim, so an install changed after it was linked is not run. A link left behind by an image that no longer holds the install is replaced.
Without the build arg, a first use of Claude Code or Codex on an API-only server fails and names that build arg. OpenCode is off on an API-only server because it installs its plugin package from npm every time it starts, and that package's dependencies are not locked.
