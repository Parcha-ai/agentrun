---
packages: @parcha/agentrun-serve
kind: fix
---
A Postgres store no longer refuses a call for time its own process was held: a new connection's connect and a busy pool's wait count only the time the process could run, as a transaction's deadline already did. A server whose event loop was held for seconds (a long run's view built) answered StoreDeadline ("no connection ... within 4000 ms", "... came free within") for a database that had answered. A database that does not answer is still refused at the same bounds, and within three times them of wall time however often the process is held (`GETTING_CEILING`: a 4 s connect by 12 s).
