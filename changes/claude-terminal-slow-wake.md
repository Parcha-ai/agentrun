---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude`: a message typed while the run is paused is no longer called undelivered when the run takes longer than 30 seconds to wake. The terminal says that the run is still waking, and the message goes in once, as soon as it is back.
