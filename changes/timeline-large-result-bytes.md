---
packages: @parcha/agentrun-serve
kind: fix
---
A read of a run with a very large tool result holds the server's event loop for less time. Every read sized the result's row by walking it one character at a time, about 0.65 s for a 20 MB result. The size is now counted natively, the same count with lone surrogates included, in about 30 ms. The console's browser, which has no native count, counts by UTF-16 unit.
