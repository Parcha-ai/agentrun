---
packages: @parcha/agentrun-serve
kind: fix
---
A working CLI run's `last_progress_at` now moves while its turn sits in one long call. The run's record writes nothing between a call's start and its end, so a turn whose CLI spent an hour in a subagent or a script read as if it had stopped at the call's start, even though its model requests kept leaving and being booked. Those requests are recorded in the CLI's session, which the turn reader skipped. A request that leaves or is booked while a turn is open now counts as that turn's progress, at the time its record gives. An entry with no `at` also takes its message's timestamp when it has one (an input written into an open turn) before falling back to the read's time. Progress still only moves forward.
