---
packages: @parcha/agentrun-dsl, @parcha/agentrun-serve
kind: fix
---
A workflow run that fails at a step before anything of that step was written to its journal, such as a read of a state path no node wrote (which a save only warns of when the read sits past a map), now names that step. Its error reads `each, ask; failed at sum: interpolation path "fuond" is not present in the state`, and its graph draws `sum` failed. It used to read `each, ask: interpolation path ...`, naming the map that worked, with `sum` drawn not run and no node failed. The recovery driver gains `failed()`, which commits its frame once more when the run fails, so the journal holds every node the run began and never committed; the workflow task calls it before the run's terminal commit.
