---
packages: @parcha/agentrun-serve
kind: fix
---
A run's runner floor rises to 37 on Postgres, so a runner of an earlier build left claiming from the store stops instead of failing runs it chooses a model for differently.

Upgrading: Postgres migration `0037` changes no table and raises the runner floor to 37. A runner of an earlier build could still claim from the store beside this server (its schema knowledge, 36, passed the floor) while choosing a run's model differently from what the server admits: it refused a namespaced gateway id such as `agent-model/fireworks/kimi-k3` by its own name check, after the run's sandbox had started. Drain and stop runners of earlier builds, start this build's server, then start this build's runners. A runner of an earlier build still running reads the floor at its next lease renewal, claims nothing more, hands its runs back and exits 3, logging "its runner floor rose to 37, above the version this runner knows (36)"; one started later is refused at its start. This build's runners name their agentrun version in those words too ("this runner (agentrun <version>) knows …"). On SQLite nothing changes.
