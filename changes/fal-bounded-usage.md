---
packages: @parcha/agentrun-serve
kind: fix
---
When fal reports billed seconds for a job with an unknown charge, the runner uses the rate selected by the submitted settings and their defaults. For example, Kling v2.6 uses the audio rate when audio is on. If the settings leave the rate uncertain, the job keeps its hold. A charge reported by fal still takes precedence.
