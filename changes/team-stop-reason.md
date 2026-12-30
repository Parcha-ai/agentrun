---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: fix
---
The team wall keeps showing why a worker could not start after its team stops. On a stopped worker's trigger, `disabled.reason` stays `team_stopped` and `disabled.before` records when and why the trigger was already off. A worker's start that a person turns off records `turned_off_by_person`, starts nothing that was already due, and no longer counts as open for its lead.
