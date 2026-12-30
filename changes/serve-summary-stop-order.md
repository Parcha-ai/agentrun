---
packages: repo
kind: ci
---
The serve tests cover stopping both during a read and while waiting for a summary. They check that exactly one turn receives the next message even when a summary answers last.
