---
packages: @parcha/agentrun-kernel
kind: fix
---
The account fields of a model provider's error are cut before it is passed on.
The cut also applies to recognizable account fields in malformed JSON, including an unfinished value.
