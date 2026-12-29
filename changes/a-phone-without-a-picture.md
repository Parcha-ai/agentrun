---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
When a new phone shows no picture of its screen, the same start asks for one other phone and uses that one: once, within the start's own time, and only after the vendor says the first one is gone. A stop in between ends the start.
- A second phone without a picture ends the start as before, in the same words. Its error is now `retryable: true`, since another start gets another phone.
- A computer provider may say whether a computer it released is gone (`gone(ref)`), for a vendor that answers a delete before the computer has ended.
