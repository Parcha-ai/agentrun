---
packages: @parcha/agentrun-serve
kind: fix
---
A runner whose event loop is held longer than a lease no longer loses every run it holds. A long synchronous step (a cut of a long text, a garbage collection over a large heap) used to hold the runner's claim renews with it. Each lease ran out, another runner claimed each run within a poll, and the held runner handed back every run at once (`runner_hand_back cause=claim_lost why=not_renewed`).

On a Postgres store a runner now starts a renew keeper: a worker thread with its own connection to the store.

- While the runner's loop is held past one renew interval, the keeper renews the claims the runner holds, once per renew interval, under the store's ordinary fence. It only extends a lease that has not run out, at the claim's own epoch and runner. It never revives a lease or claims a run.
- When the loop comes back, its claim renews and the run goes on where it was.
- A loss deadline that fires on time while the keeper renewed meanwhile sends one renew first, as a late one does.
- The keeper covers a hold of up to 90 s. A runner whose loop stays held longer still lets its runs go one lease later, as before.
- Each renew the keeper makes is logged as a `runner_renew_keeper state=kept` warning, with how long the loop had been held.
- `AGENTRUN_RENEW_KEEPER=off` turns it off. The SQLite store has no keeper.
- The keeper holds up to 3 more Postgres connections per runner: its lease connection, its ready check and one pool connection.
