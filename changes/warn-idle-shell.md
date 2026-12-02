---
packages: @parcha/agentrun-serve
kind: fix
---
An apply of a package whose computer is a sandbox shell, but none of whose tools runs in one, now warns under `computer`. Before, a package listing `computer: [shell]` with `tools: [web_search, web_fetch]` applied with no warning, and every run then started a sandbox the agent could not use. The warning names the package's tools and says how to fix it: add `bash` to `tools`, or set `computer` to `[none]`. A package naming no tools gets the shell's own and is not warned, nor is one on Archil's serverless exec, which starts nothing until a command asks.
