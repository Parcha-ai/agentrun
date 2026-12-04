---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: fix
---
The OpenAPI document now lists `revision` on `POST /v2/agents/{agent_id}/runs` (`RunCreate`): the id of the agent's revision the run starts on, default its current one. The server has always taken it, so the TypeScript and Python clients now type it and `agentrun` gains `--revision` on the run create command. Each route's JSON body fields are now one list that both its handler's unknown-field check and a test against the served document read, so a field the handler takes and the document leaves out (or the other way) fails CI.
