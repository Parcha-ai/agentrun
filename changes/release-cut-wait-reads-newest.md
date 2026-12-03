---
packages: repo
kind: ci
---
A release cut's wait for an unfinished release also reads the newest release runs, each with its own status. GitHub's status filter listed beta.90's run, in progress between its jobs, under no unfinished status, so beta.91 was tagged and dispatched while beta.90 still ran.
