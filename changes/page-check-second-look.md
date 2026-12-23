---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: fix
---
The page check reads a long doubtful window a second time, in smaller pieces, so that a short instruction in a long text is scored beside less of it. A window that is not marked, is longer than 4,000 characters and has `injection` at least 0.15, or `disclosure` at least 0.25 or missing, is cut in pieces of 4,000 characters, overlapping by 400. A piece has its own lines: one read with `injection` at least 0.94 marks it; otherwise it is clean after one read where `disclosure` is under 0.20, and is otherwise marked only where the mean of three reads has `injection` at least 0.44 and `disclosure` at least 0.27. Such a window takes up to 16 requests where it took one, all counted and paid as page checks.
