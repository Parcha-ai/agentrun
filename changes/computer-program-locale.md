---
packages: @parcha/agentrun-computer
kind: fix
---
Programs on a Linux computer start with a UTF-8 locale when available unless the caller specifies `LANG`, `LC_ALL` or `LC_CTYPE`.
