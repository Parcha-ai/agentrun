---
packages: @parcha/agentrun-serve
kind: feature
---
A start and a message can name the time zone of the person who writes: `time_zone` on `POST /v2/agents/{agent_id}/runs`, `POST /v2/runs` and `POST /v2/runs/{run_id}/messages`, an IANA name such as `America/New_York`. When it is another day for them than the day the run's agent is told, the agent reads their words with one sentence after them that names their day, so "tomorrow" is their tomorrow. Once an agent was told a person's day in a run, it is told it with each later message that names a zone. The zone is not kept, only the day, and the sentence is in no timeline row, share, export or learning. A zone the server does not know is passed over. `features.messages.time_zone` says whether the server takes the field.
