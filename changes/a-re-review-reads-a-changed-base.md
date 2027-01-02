---
packages: repo
kind: ci
---
A re-review of a pull request whose base branch was changed reads the whole change against the new base. Open and settled findings are carried over. A new thread of another reviewer lets a read commit be asked for again. A finding or comment at a file of `LEAVE_OUT` stays open, and the review says that the file was not given. With `EGRESS` none, a re-review sends nothing to a server that does not say it can run without a network.
