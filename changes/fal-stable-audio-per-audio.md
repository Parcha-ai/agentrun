---
packages: @parcha/agentrun-serve
kind: fix
---
serve's fal price table no longer claims Stable Audio 2.5 (`fal-ai/stable-audio-25/text-to-audio`) is billed by the length its `seconds_total` names. fal's pricing API bills it per audio, and a job priced in that unit was already held at one audio, so no charge changes. What changes: the table states it per audio, which clears the weekly freshness check's price-shape finding for it, and the fal listing offers it as priced by count. If fal's pricing API ever states it per second or per minute, the job is refused as unpriceable rather than held at `seconds_total` times the per-second price.
