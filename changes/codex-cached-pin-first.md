---
packages: @parcha/agentrun
kind: feature
---
EXPERIMENTAL (`agentrun codex`): the pinned Codex, once it is in this user's cache, runs before the `codex` on PATH, and that one is no longer run for its version first. Finding the cached one is a file check. The `codex` on PATH cost a `codex --version` run before the run was asked for, and its own start for the TUI. For a `codex` installed by npm, each of those starts Node first. Measured through a launcher and npm's shim, rejoining an agent's live session: the TUI was drawn at 0.8 to 1.2 s instead of 1.4 to 2.2 s.

The pinned one is in the cache once a run has fetched it, which happens when the `codex` on PATH is of another version, or there is none. With `--codex` or `CODEX_BIN`, the program given still runs as it is given.
