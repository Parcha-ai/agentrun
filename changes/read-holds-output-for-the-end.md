---
packages: @parcha/agentrun-computer
kind: feature
---

computerd's `process.read` with `waitMs` holds bytes that came while the process still runs up to 20 ms for its end, unless they fill `maxBytes`. A short command's output and `exited` now come in one read, so a caller far from the computer pays one round trip where it paid two. A process still running gets its output after at most those 20 ms, as before.
