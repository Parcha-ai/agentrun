---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
A stop or cancel that names an earlier message leaves a resting run's wakes and workers alone if the run accepted a later message from a person or a standing trigger. A refused message can still be named. If only the run's own wakes or worker news followed it, the request works as if it named the newest message.
