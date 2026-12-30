---
packages: @parcha/agentrun-serve
kind: feature
---
Experimental, off by default: with `free_times` in `AGENTRUN_DEVICE_ANSWERS` an answer can say `not_all: true` beside `free`: some calendar on the device was not looked at, for whatever cause. Which one, and how many, can't be sent. The agent then reads that the person may be busy at these times. The question says with `not_all: true` that the server takes it, and an answer without the field is taken and told to the agent as before.
