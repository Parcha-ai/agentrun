---
packages: @parcha/agentrun-serve
kind: fix
---
Speed up the file copy at the end of a call: on a computer whose folder is copied to the run's folder, a 30 MB file is copied in seconds instead of minutes, and many small files are copied sooner too.
