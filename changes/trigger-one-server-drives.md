---
packages: @parcha/agentrun-serve
kind: fix
---
Two servers on one store no longer both act on a trigger's due firing, and `max_active_runs` holds across them. Each server kept the firings it had in hand in its own memory, so a second one could hand the same firing to the launch hook again, or start a run in a place the first had just given away. They are now kept in the store while a server works on them, and a firing left by a server that went down is taken up within two minutes. The migration adds the table `trigger_holds`, which no earlier build reads. While a server of an earlier build is still up beside a new one, the two do not count each other's, as before.

Migration `0051_trigger_holds.sql` (expand).
