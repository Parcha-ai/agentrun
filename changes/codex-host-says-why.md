---
packages: @parcha/agentrun-harness-codex
kind: fix
---
A Codex code-mode turn whose host exits before Codex's handshake now says why. Before, the turn failed with Codex's transport error alone ("code-mode host transport failed ... BrokenPipe"), whatever stopped the host. That included a script jail refusing to start it, which writes its reason to the host's stderr, and Codex logs that stream only at debug. The adapter now runs Codex's app-server with `RUST_LOG=error,codex_core::code_mode_host=debug`. That is Codex's default, errors only, plus the host's stderr lines. The turn's error then leads with what the host said: `codex-code-mode-host did not run the model's script: the host said "agentrun-jail: ...; nothing ran"; Codex answered it ...`. On the pinned Codex, the filter adds those lines and nothing else. A host that runs normally writes none. The model's commands don't see the variable, because their environment stays the shell policy's core set.
