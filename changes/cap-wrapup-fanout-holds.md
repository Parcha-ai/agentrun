---
packages: @parcha/agentrun-serve
kind: fix
---
A capped run that fans out to subagents no longer has its children's tool calls refused while it has spent a fraction of its cap. The wrap-up (the gate that answers "Budget nearly spent: stop calling tools and answer now from what you have.") counted each sibling's model request in flight at its whole hold, the room the cap lends a request asking its whole output allowance, so a few children streaming at once read as the cap spent. It now counts each in-flight model request at the lesser of its hold and one typical step + the least answer; every other hold at worst case. The wrap-up note reads the same figure. The cap's admission is unchanged and still holds every request at its worst case, so the cap stays a hard ceiling: when the children do spend their whole holds, the next request that does not fit waits for them, then the run pauses for a raise in words that name the cap.
