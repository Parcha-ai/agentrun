---
packages: @parcha/agentrun-serve
kind: fix
---
A tool call's budget check uses the cap and the ceiling from one moment. A raise during the check counts from the next call.
