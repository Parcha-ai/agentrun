---
packages: @parcha/agentrun-serve
kind: fix
---
A run in its own process reads a file of 32 to 64 MiB whole: `pdf_pages` draws a PDF of that size, where the read failed before. A file that changes while such a read is under way is refused with a message that says so, never returned as a mix of two versions. The limit of 64 MiB for one read is unchanged.
