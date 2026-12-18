---
packages: @parcha/agentrun-serve
kind: fix
---
A run's Timeline usage row counts its tool calls that book a charge as "metered tool calls" instead of "paid tool calls" ("Cost: $0.0130 over 1 model request and 1 metered tool call"). The old word claimed a price the server may not ask: a host that prices tool calls its own way, or not at all, books the same charge, and the row called those calls paid when the run was billed nothing for them. "Metered" says only that the call was counted, which pairs with the row's existing "1 tool call not metered". The count, the row's `usage` and the run's cost are unchanged; a reader that matched the old words on the row's `summary` must match the new ones.
