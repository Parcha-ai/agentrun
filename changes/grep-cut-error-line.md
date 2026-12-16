---
packages: @parcha/agentrun-serve
kind: fix
---
On Archil, a grep whose only error is one unreadable file with a very long path (longer than the 2 KiB of ripgrep's error output kept) now reads as a search that ran, as a shorter one does, instead of failing as unavailable. The cut line is taken as a file's error only when it ends as one does, so other cut output still fails the search.
