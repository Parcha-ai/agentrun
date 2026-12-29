---
packages: @parcha/agentrun
kind: fix
---
`agentrun codex` starts again on a Codex an older CLI cached under umask 002. It was refused because an inner folder is group-writable, though the folder around it lets no one else in.
