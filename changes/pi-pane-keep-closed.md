---
packages: @parcha/agentrun-serve
kind: fix
---
A pi pane keeps a person's `!command` output file in the sandbox whole. pi 1.5.2 answers the command before its output file is flushed and closed, and the pane copied the file as soon as the answer came. On a long output it could copy part of the file and then delete the rest on the runner. The pane now waits until pi has closed the file before copying it: on Linux until no descriptor of pi's resolves to it, elsewhere until its size holds still. It deletes the runner's copy only when the size it copied is the file's whole size. A file pi still holds open after 10 s is not kept, and the pane's log says so, instead of keeping a short copy.
