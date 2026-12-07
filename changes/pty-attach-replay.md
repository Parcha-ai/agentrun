---
packages: @parcha/agentrun-serve
kind: fix
---
Terminal viewers attaching to a running pane now receive a snapshot that includes output already sent to other viewers. Output that arrives during the snapshot follows in order.
