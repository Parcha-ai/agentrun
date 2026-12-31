---
packages: @parcha/agentrun-serve
kind: fix
---
Mission Control's Needs you asks the server only for failures of the last 24 hours (`failed_since` with `scope=needs_person`), so older ones take no place in the pages it reads; a server that doesn't know the parameter is read as before. Where its counts may not be all, a group of failures with the same error says so too: "3+ runs failed", with "Run these again" for the runs listed under it. Where the counts are complete it says "3 runs failed" and "Run all again".
