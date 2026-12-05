---
packages: @parcha/agentrun-harness-codex
kind: fix
---
Four cleanups around a Codex session's start at open. A start stopped before it reaches the session's folder now wipes nothing: a late open or a retry on the same folder no longer takes another drive's `CODEX_HOME` from under it. A drive that fails in its setup, after it took the start made at open, now kills that app-server and closes its model proxy; before, both were left running. A machine whose model proxy fails while its options are built now waits for the catalog read it started, so no rejection goes unhandled and the read's process is gone when it refuses. A session no longer leaves abort listeners behind: the start's listener goes once its drive takes it, and the host port's listener on the host's signal goes when the session closes.
