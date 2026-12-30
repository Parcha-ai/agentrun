---
packages: @parcha/agentrun-serve
kind: fix
---
When you stop a Pi run mid-answer, its next request holds the saved part of the answer and one note that you stopped it, also after a change of runner.
