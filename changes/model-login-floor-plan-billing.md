---
packages: @parcha/agentrun-serve
kind: fix
---
Runs with `model_access` now wait until every live runner is 0.1.0-beta.1127 or later, the first release that keeps `billing: "plan"` on usage lines. The floor was 0.1.0-beta.1126, whose runners drop that mark, so a host could read plan tokens as key-paid ones. While an earlier runner is live, `features.model_login` is false and a start with `model_access` is refused with 503 `unavailable`; upgrade the runners to clear it.
