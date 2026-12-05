---
packages: @parcha/agentrun-kernel
kind: fix
---
The tool schema check no longer compiles the JSON Schema 2020-12 meta-schema in each process on its first check, about 100 ms of a run's start: the package's build compiles it ahead of time from the pinned ajv. Verdicts and messages are unchanged.
