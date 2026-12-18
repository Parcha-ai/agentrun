---
packages: @parcha/agentrun-serve
kind: fix
---
A fal job a model gateway's pricer refuses before sending it to fal is no longer booked as a charge of unknown amount. The gateway answers such a refusal with its error type `fal_pricer_unavailable` (503: it can't price the job right now) or `fal_unpriceable` (422); the fal tool read the 503 like any 5xx, as a job that may have been made, so it held the call's price and booked an unknown charge, and the run's cost stayed unknown until its host gave up waiting for a price. The tool now reads either type as a job never made: it charges nothing and its words say "No job was made and nothing was charged." Any other 408 or 5xx is booked as before, and fal's own answers on the direct route are unchanged.
