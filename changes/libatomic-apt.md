---
packages: @parcha/agentrun-serve
kind: fix
---
The image installs Node's libatomic from Debian's libatomic1 package instead of copying the library in, so the shipped image's package list holds it and an image scanner reports its advisories. The build stages still copy it, as they did.
