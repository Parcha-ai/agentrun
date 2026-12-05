---
packages: @parcha/agentrun-serve
kind: fix
---
A server that reaches its models through a gateway but holds no gateway key (`AGENT_MODEL_BASE_URL` set, `AGENT_MODEL_API_KEY` unset, each run bringing its own `model_key`) keeps a package's `model.prefer`, model choices and tier model when the gateway refuses to list its models without a key (401 or 403). Before, the deploy dropped the package's model with "the gateway's list of models could not be read" and the agent ran on the server's default. The run's own key now decides whether the gateway serves the model. A server that holds a key the gateway refuses still skips the model and says so.
