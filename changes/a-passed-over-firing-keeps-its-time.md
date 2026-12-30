---
packages: @parcha/agentrun-serve
kind: fix
---
A trigger firing the server passed over is no longer put off again each time other work arms the trigger timer.
A due firing another server had in hand and a failure whose `trigger.failed` is not queued yet are looked at 5 seconds after the server passed them over, and a run's wake that the launch hook's host did not deliver is taken back when its window ends. Each could wait until the server had been quiet for 5 seconds.
