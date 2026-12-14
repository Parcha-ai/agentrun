---
packages: @parcha/agentrun-serve
kind: fix
---
Reading a large tool result gives pending requests a turn before parsing and avoids hashing the entire result for a short preview.
