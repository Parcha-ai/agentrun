---
packages: @parcha/agentrun-serve
kind: fix
---
When a person messages a worker after a team stop, the worker rejoins the team and keeps any earlier settings that disabled its start. The lead can message it again and hears of its next end once. A stopped lead hears no news until a person messages the lead itself.
