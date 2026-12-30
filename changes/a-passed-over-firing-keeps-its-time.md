---
packages: @parcha/agentrun-serve
kind: fix
---
A trigger firing the server passed over is looked at again about 5 seconds later, however busy the other triggers are.
This covers a due firing another server had in hand, a failure whose `trigger.failed` is not queued yet, and a run's wake the launch hook's host did not deliver in its window. Each could wait until the server had been quiet for 5 seconds.
