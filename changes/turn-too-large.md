---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose turn cannot be written because its journal commit is larger than the channel's 32 MiB frame now fails with `turn result too large (N bytes, frame M)`. Before, a run whose reply was too large to commit failed with `Session failed after a storage error; close and reopen it`, which did not say what was wrong. Ordinary tool results cannot get that large: their text is capped at 120,000 characters and an image `read` returns is capped at 3,932,160 bytes. A result that carries several full-size images still can, because images are not counted against any total. The run ends for good (`turn-too-large`) and is not claimed again. The commit is measured once, when the channel serializes it to send it.
