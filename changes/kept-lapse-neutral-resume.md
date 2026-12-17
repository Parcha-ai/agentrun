---
packages: @parcha/agentrun-serve
kind: fix
---
When a parked run wakes after the time to keep its desktop, phone or sandbox has passed, the note on its new computer says "The time to keep the desktop has expired." instead of "The desktop wasn't kept: 10 minutes passed.": a keep for a delivery's wait can be a few seconds. The run's computer view says the same once a kept computer's time passes. The live view's words for a park whose cause is known are unchanged.
