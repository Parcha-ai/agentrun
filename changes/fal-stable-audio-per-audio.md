---
packages: @parcha/agentrun-serve
kind: fix
---
A Stable Audio 2.5 job (`fal-ai/stable-audio-25/text-to-audio`) on the direct fal route is held at fal's price for one audio, the unit fal's pricing API bills it in. serve used to read its `seconds_total` as the billed length, so a job for 30 seconds of audio was held at 30 times fal's $0.20 per-audio price, $6.00, and charged as such. It is now held at $0.20. Should fal's pricing API ever state it per second again, the job is refused as unpriceable rather than held at a length serve has no rule for.
