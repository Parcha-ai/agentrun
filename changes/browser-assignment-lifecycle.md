---
packages: @parcha/agentrun-serve
kind: fix
---
Browser tools now share session state across handles for the same provider and runner claim. A run can recover its active browser, and cleanup can retry a close and read final usage without reopening the session.
