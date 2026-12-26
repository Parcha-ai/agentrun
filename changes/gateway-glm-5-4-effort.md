---
packages: @parcha/agentrun-serve
kind: fix
---
A run on a GLM model through a model gateway, named as Z.AI names it (`glm-5.4`), takes the thinking levels that model has. `GET /capabilities` listed none for it, and a run that asked for `max` was refused with "This model and harness only support default reasoning". GLM 5.4 offers `low`, `high` and `max`; it always thinks, so there is no off.
