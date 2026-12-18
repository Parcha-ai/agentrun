---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: feature
---
The Codex adapter is pinned to Codex 0.174.0 (was 0.164.0): `@openai/codex@0.174.0` is the peer and the build the server installs on first use, with every binary, code-mode host and npm integrity pin read from the published 0.174.0 packages. Codex 0.174.0's bundled catalog marks three more models code-mode only: `gpt-6.2-sol`, `gpt-6.2-astra` and `gpt-6.1-terra`. A session on one of them, the Codex harness's default `openai/gpt-6.1-terra` included, now runs the model's scripts in Codex's own code mode, where it used to be offered the host's tools one by one and the host's codemode. Codex 0.174.0 offers a code-mode model no web search, so `webSearch: "live"` searches only on a classic model.
