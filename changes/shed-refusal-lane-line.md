---
packages: @parcha/agentrun-serve
kind: feature
---
A read the server refuses under load is now logged with whose lane it was: a `read_shed` line names the reason, the lane's source (`workspace`, `person` or `key` for a caller's lane; `host` for the reads a server token sends for no one; `session` for the console's; `sweep`), an 8-hex digest of the lane, the lane's bound and reads in flight, and the server's. A `caller_busy` refusal covers every lane at its bound, so before this a shed could not say whether a caller's lane or the host lane filled.
The digest is an HMAC under a salt drawn at each start, so one lane's lines group together while no line names a workspace, person, key or token, and the same lane gets another digest after a restart. One lane gets at most one line every 5 s, with `refused` counting its refusals since its last line, and the server at most 50 lines in those 5 s, a `read_shed_suppressed` line saying how many it held back, so a long or wide shed does not flood the log. The 503 answer is unchanged.
