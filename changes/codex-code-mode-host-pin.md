---
packages: @parcha/agentrun-harness-codex
kind: fix
---
The adapter now checks Codex's code-mode host (`codex-code-mode-host`, the binary a code-mode model's `exec` runs in) against a pinned sha256 per target, as it checks Codex's own binary. It looks for the host where Codex does: the package's `codex-resources/` first, then beside Codex. A host that is not the pinned build is refused with `CodexPinMismatch` (pin `code_mode_host_sha256`), and a missing one with `CodexNotInstalled`, before any run starts. `codexPins()` now includes `hostSha256`, and `CODE_MODE_HOST_SHA256` is exported.
