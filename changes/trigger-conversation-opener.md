---
packages: @parcha/agentrun-serve
kind: fix
---
A webhook trigger's conversation keeps the firing opening it in the store (`trigger_conversations.opener`, Postgres migration 0038), so a later event of that thread waits for its run, never a second run or a skip, even while the launch hook's host holds the opener with no run yet.
