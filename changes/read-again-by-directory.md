---
packages: @parcha/agentrun-computer
kind: fix
---
A synced folder with many files written at once is checked again in far fewer requests: where most of a directory's files are read, the directory is read as one archive instead of one request for each file.
