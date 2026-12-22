---
packages: @parcha/agentrun-kernel
kind: feature
---
`ResultBudget.maxBytes` bounds one tool result in UTF-8 bytes, for a harness that hands its model only so many: the tool bridge cuts a longer one to fit, its note counted, and records the cut as it does the others. A read a script made is not held to it. Absent, nothing changes.
