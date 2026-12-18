---
packages: @parcha/agentrun-serve
kind: fix
---

On the model gateway, the `fal` tool no longer refuses a job only because its price can't be worked out here: fal's price could not be read through the gateway (an error or no answer), fal states no price for the model, or the job's units are not set by its input and no worst case bounds them. The job is sent and held on the run's cap at up to $3 (`FAL_UNPRICED_HOLD_USD`), or at what the cap has left when that is less. It is booked at the charge the gateway states for it, and at $0 when the gateway states none, never at the hold. Direct, on a server's own fal key, with `AGENT_FAL_ESTIMATE=off`, and for OpenRouter's video routers and fal's session endpoints, such a job is still refused unsent. A price read the gateway refused now says its status and the gateway's words in the refusal (for example `its get_pricing answered 403: ...`), instead of "answered an error".
