---
packages: @parcha/agentrun-serve
kind: fix
---
When an agent edit has an invalid name or version, the server now suggests the name or version the edit accepts or tells you what to omit. Inline runs point you to the external version instead of suggesting a version the definition cannot set.
