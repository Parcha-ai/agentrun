---
packages: @parcha/agentrun-serve
kind: feature
---
Experimental, off by default: with `calendar_entry` in `AGENTRUN_DEVICE_ANSWERS` an entry's `start` and `end` can stand without an offset, like `2027-01-04T12:30:00`. They then mean the clock of the person's device, and a client must not read them as UTC. The tool asks the agent to write them so, and to give an offset only for a time it knows in another zone. Both have an offset, or neither. After the person added an entry the agent is told that what stands in the calendar isn't known.
