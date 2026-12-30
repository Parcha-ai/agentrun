---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
When a new phone shows no picture of its screen, the same start asks for one other phone and uses that one: once, within the start's own time, and only after the vendor says the first one is gone. A stop in between ends the start.
- There is never a third phone: whatever the second one fails of is the start's failure. Without a picture it ends in the same words as before, and that error is now `retryable: true`, since another start gets another phone. A phone its provider did not end keeps `retryable: false`, and the words say so.
- A computer provider may say whether a computer it released is gone (`gone(ref)`), for a vendor that answers a delete before the computer has ended.
