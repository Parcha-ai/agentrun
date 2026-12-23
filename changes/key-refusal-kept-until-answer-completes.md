---
packages:
  - "@parcha/agentrun-kernel"
kind: fix
---

A refusal of the run's model key is taken back only once another answer has completed without an error, not when that answer begins: a run no longer fails, instead of waiting for its key, when the other answer breaks after its headers.
