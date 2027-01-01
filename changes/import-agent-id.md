---
packages: @parcha/agentrun-serve
kind: feature
---
An import can name the agent it copies to by its id. Send `to_agent_id` in place of `external` to `POST /v2/workspace/disk/import`. To copy the same agent's files from its other disks, use its id for both `from_agent_id` and `to_agent_id`. An import keeps the permissions of a folder that is already there, and names the folder when they differ.
