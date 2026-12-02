---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
On a server whose models go through a gateway (`AGENT_MODEL_BASE_URL`), a package's `model.prefer`, its model choices and its `fast` and `strong` models are kept when the gateway serves them. Apply asks the gateway's `GET /v1/models`, and keeps a model when the harness runs it and the gateway lists the id the harness sends it as. Before, apply always dropped `prefer` there and refused every choice, so an agent deployed from the CLI with `prefer: agent-model/particle-1` ran on the server's default model. The list is read once per gateway and read again when a model is missing from it. A model the gateway does not list, or a list that can't be read, is still skipped (a choice refused), and the `model` warning says which.

An agent deployed before the fix keeps its dropped model, because an unchanged package redeploys as `up_to_date`: redeploy it with `agentrun deploy DIR --force`. `--force` now applies an up-to-date package again (it only replaced an agent edited on the target before), and the apply keeps the agent's revision when nothing differs.
