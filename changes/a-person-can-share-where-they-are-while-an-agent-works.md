---
packages: @parcha/agentrun-serve
kind: feature
---
Experimental, off by default: with `AGENTRUN_LIVE_LOCATION=1` beside `AGENTRUN_DEVICE_ANSWERS=location`, an agent's question that asks where the person is can also ask to follow them while it works (`live: true`). A person who says yes answers with `live: true` in `given`, their client sends the newest place with `PUT /v2/runs/{id}/location`, and the agent reads it with its `person_location` tool. Only the newest place is kept, and no read of the run shows it. Sharing ends for good when the agent is done, with a stop, when anybody but the person who shares writes to the run, an hour after the answer, after 15 minutes without a place, or with `DELETE /v2/runs/{id}/location`; the person's client is told why (`ended_by`). `features.live_location` in `GET /v2/capabilities` says it is on. Without the setting nothing changes.
