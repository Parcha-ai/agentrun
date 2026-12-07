---
packages: @parcha/agentrun-serve
kind: fix
---
The learning bench (`node packages/serve/scripts/learn-bench.mjs`) waits for a learning run's end-of-run compile turn: a step settles once `GET /runs/{id}`'s `learning_work` is no longer `running`, so the next step no longer starts mid-compile and each series records its compile and workflow. A workflow held and compiled again reports its current revision's decision, with every decision in order in `metrics.workflow.history` and the summary (`held@05 → promoted@07`). The bench's scratch folder is removed even when a harness install left read-only folders in it, so the run no longer exits 1 after writing its results; any other removal failure still fails it. The bench README says how to run it through an OpenAI-compatible gateway that names models without a provider (`AGENT_MODEL_GATEWAY_IDS=bare`, with `AGENT_MODEL` the bare id).
