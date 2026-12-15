---
packages: @parcha/agentrun-serve
kind: fix
---
A webhook trigger's hook (`POST /hooks/{trigger_id}`) now reads its trigger once for every request: when the id names no trigger, a trigger that is on, or one that is off. Before, an id that named no trigger that was on cost a second read, to look for one that was off, so a request with an unknown id took slightly longer than one with an id that was on. The answers are unchanged: a request signed with an off trigger's own secret gets 409 `trigger_off`, and every other refused request gets the same 401.
