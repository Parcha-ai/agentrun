---
packages: @parcha/agentrun-serve
kind: fix
---
The fal pricer quotes ElevenLabs Music v2.5 from a prompt’s `music_length_ms` or the sum of a composition plan’s chunk durations. It rounds the whole song up to the next minute. A prompt that leaves the length to the model still has no exact quote.
