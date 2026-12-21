---
packages: @parcha/agentrun-serve
kind: fix
---
An agent's file edit no longer holds its run for minutes on a large rewrite. pi's edit tool diffs each edit before it writes, on the thread that serves the run. jsdiff's line diff grows with the square of the changed lines: an edit that rewrote every other line of a 20,000-line file took about two minutes, so the run was ended as hung, and a resumed run met the same edit again. The workspace now patches pi (`scripts/pnpm-patches`) so all the diffs of one edit share a 2-second budget. A part of the file whose diff runs past it is shown and patched as one replacement: the edit is written in full and its patch is exact, only not minimal. That edit now takes about 2 seconds.
- The patch applies where this repository installs pi: its checkout and the server image built from it. An install of the published `@parcha/agentrun-serve` from npm resolves pi unpatched.
