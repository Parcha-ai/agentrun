---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A run can start with the whole folder of an earlier run of the same agent: `files_from_run` on POST /v2/agents/{agent_id}/runs and POST /v2/runs, from a server token.
Every file, folder, link and mode is copied before the agent's first step, read back and compared; there is no limit of its own on their number or size. The earlier run is only read, and deleting either run leaves the other's files. A copy that can't be finished fails the new run in words, and no agent starts on part of a folder. What the earlier run's reads cut of its files is cut in the new run too. The earlier run has to have ended. Where its last files could not all be saved, the start's answer says in `warnings` that files may be missing. `features.files_from_run` (GET /v2/capabilities) says when the server takes it, and `features.files_from_run_any_folder` whether it takes an earlier run's folder of any kind.
