---
packages: @parcha/agentrun-harness-codex
kind: fix
---
A Codex session whose drive stopped while its model catalog was being read no longer ends the process. The read failed before the machine waited for it (while the model proxy started), and that failure had no handler, which Node treats as fatal by default. The acquire still fails in the stop's words.
