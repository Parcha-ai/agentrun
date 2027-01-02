---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
Native Missions, named local Projects, and wildcard workspace agent delegation (`tool_settings.team.agents: ["*"]`) on top of native Teams and Wakes: `POST`/`GET /v2/projects` and project files under `<data>/projects/<slug>/` (seeded into `project/` on runs and synced back before completion), `POST`/`GET /v2/missions` and `POST /v2/missions/{mission_id}/stop` with auto-ensured `team-lead` and `specialist` agents, and `/missions` and `/projects` views in the OSS console.
