---
packages: @parcha/agentrun-serve
kind: fix
---
A monid grant a save did not read because the key's reads under monid's rate were spent for the save's time is refused in words that say so, and say when a save sent again reads on: "monid's listing of it could not be read (not sent: the key's reads under monid's rate are spent for this save's time; saved again in 38 s or later, it reads on from what this save read)". It said "monid could not be reached: no answer within the save's time", though monid was never asked. A read never sent because the save's time had already run out says "(no answer within the save's time)", without "monid could not be reached". The field's `reason` stays `unread`, so a caller that reads it still sends the save again.
