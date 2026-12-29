---
packages: @parcha/agentrun-serve
kind: feature
---
An API-only server can run OpenCode from its own image, and fetches nothing at run time. Build the image with `AGENTRUN_BAKE_HARNESSES=opencode` (about 205 MiB) and name `opencode` in `AGENTRUN_SERVE_HARNESSES`. The build lays the pinned OpenCode from a lock the server ships and seals it, as it does Claude Code and Codex. Without the bake, with one that no longer matches its seal, or with OpenCode not named, the server refuses it and says why. The public image is unchanged. On any other server, an image that holds OpenCode runs that copy in place of the one beside the server.
