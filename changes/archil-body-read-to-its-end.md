---
packages: @parcha/agentrun-serve
kind: fix
---
A read from an Archil disk now ends with the end of its body, not at its last byte, so reads that share a connection don't disturb each other.
