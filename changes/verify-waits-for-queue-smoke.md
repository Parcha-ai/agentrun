---
packages: repo
kind: ci
---
The release's verify job now waits up to 6 minutes, not 3, for the merge queue's archive jobs still running on its tree. The queue's smoke smokes each cut in turn, about 110 s each. In beta.180 to beta.213 it ended up to 202 s after the verify job started looking, and beta.204 and beta.209 built archives the queue had packed and smoked, because their smoke ended 10 s and 31 s past the 3-minute wait. A job that fails ends the wait at once. A queue run of another tree is waited for too, but in those releases none ran past 3 minutes (the longest waited 155 s).
