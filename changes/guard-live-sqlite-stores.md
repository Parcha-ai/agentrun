---
packages: repo
kind: ci
---
Serve tests now refuse writable SQLite connections to a live store even when a runner or the test opens the store directly. Use `raw()` for test writes so the server or runner can finish its transaction while the write waits. Read-only connections and writes to closed stores still work.
