---
packages: @parcha/agentrun-computer
kind: feature
---
A hosted computer's create asks the daemon's four reads of itself after hello (its /proc/self/status, its own network, its working directory and its binary) at once instead of one after another, so they cost one round trip to the computer where they cost four (about 250 ms less per create from a region away). What they find, and which failure a create reports when one fails, are as before.
