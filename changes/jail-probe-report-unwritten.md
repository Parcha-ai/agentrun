---
packages: @parcha/agentrun-serve
kind: fix
---
`agentrun-jail probe` fails when it can't write its report. It used to exit 0 with nothing written when its stdout was a regular file, which can't grow under the jail's RLIMIT_FSIZE of 0, or a full device. A caller that read only its status took that as every layer held and every reach blocked. It now exits 1 and says on stderr that its report was not written. Give it a pipe or a terminal.
