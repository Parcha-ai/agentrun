---
packages: @parcha/agentrun-serve
kind: fix
---
Server shutdown drains any active upload-retention sweep before closing the store and stops the upload and heap-watch timers.
