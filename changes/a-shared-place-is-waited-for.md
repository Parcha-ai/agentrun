---
packages: @parcha/agentrun-serve
kind: feature
---
An agent that follows a person who shares where they are (`AGENTRUN_LIVE_LOCATION=1`) can wait in `person_location` until they have moved (`moved_m`), or for some seconds (`wait_s`), a minute at most in one call, instead of asking again and again. Small steps add up over waits that run out. The answer says whether they moved or the time ran out, and comes at once when they stop sharing or a message comes for the agent. Without either it answers at once, as before.
