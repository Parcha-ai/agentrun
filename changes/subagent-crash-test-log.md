---
packages: repo
kind: ci
---
The test that no call of an interrupted sub-agent runs after a crash now crashes once the log holds the end of both of its calls, read as a restart reads them. It went by a word in any stored record, one still being written included, so the restart could come before the ends were on record.
