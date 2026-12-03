---
packages: @parcha/agentrun-computer
kind: feature
---
A hosted create reads its new machine once, not three times, when the listing by the request's name holds that machine alone (about 0.3 s off each create on E2B). The read that waits for the machine to run now starts beside the first listing rather than after it. A listing that names other machines still reads each of them, as before, so a duplicate from a retried create is still found and deleted.
