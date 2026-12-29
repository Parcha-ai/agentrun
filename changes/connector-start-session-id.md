---
packages: @parcha/agentrun
kind: feature
---
Report the opaque installation-local `external_session_id` when completing `start_session` commands on servers that advertise `command_session_id`, and fall back safely when a server rejects unknown completion fields.
