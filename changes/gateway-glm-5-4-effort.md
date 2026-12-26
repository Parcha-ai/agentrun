---
packages: @parcha/agentrun-serve
kind: fix
---
A Pi run on GLM 5.4, GLM 5.3 or GLM 5.3 Flash through a model gateway, named as Z.AI names it (`glm-5.4`), takes the thinking levels the model has: `low`, `high` and `max`. `GET /capabilities` listed none for it, and a run that asked for `max` was refused with "This model and harness only support default reasoning". A level saved on the agent is sent as before, and the other harnesses keep their own levels.
