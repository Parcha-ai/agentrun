---
packages: @parcha/agentrun-serve
kind: feature
---
pi's read, and edit's read of the file it changes, ask what is at the path and the file's bytes together: one round trip to the computer where it was a stat and then a read. A file of up to one computerd read (512 KiB) is held from that first answer. What is at the path still decides: a link, a folder or a missing file is refused as before, and nothing is read through one.
