---
packages: @parcha/agentrun-serve
kind: feature
---
The Linux pane jail now accepts `--listen N` alongside file rules. A CLI that needs private loopback listeners can keep its file and signal restrictions. This requires a host with seccomp listener support and TCP-MD5. Existing launcher defaults are unchanged.
