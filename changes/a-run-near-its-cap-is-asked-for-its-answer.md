---
packages: @parcha/agentrun-serve
kind: fix
---
A run told to wrap up near its spend cap whose model ends its turn without an answer is asked once for that answer, while the cap has room for one more step and an answer. With no room, or when the model says nothing again, the run ends as before.
