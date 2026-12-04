---
packages: @parcha/agentrun-harness-codex
kind: fix
---
A Codex code-mode script that reports progress with `notify()` while it runs past its yield no longer fails its turn with "codex-code-mode-host did not run the model's script: Codex answered it with no script status: <the notified text>". Codex writes each `notify()` value as one more output under the script's `exec` call, and the adapter took the first one for Codex's answer. It now reads the script's status only from Codex's own answers: the `exec`'s, and each `wait`'s on its cell. A host that really did not run the script still fails the turn, including after the script notified.
