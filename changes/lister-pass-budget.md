---
packages: @parcha/agentrun-serve
kind: fix
---
The server's runs lister no longer fills a CPU core by itself when many runs work at once. It used to rebuild a working run's listing at most once a second and to start its next pass at once whenever the last one built anything, so with dozens of working runs it rendered timelines without pause.
- A pass stops once its builds took `AGENTRUN_LISTER_PASS_MS` (default 50 ms), and yields to the event loop between builds. The next pass starts after the idle time (400 ms) or twice the last pass's time, whichever is longer.
- The lister rebuilds a working run's listing at most once per `AGENTRUN_LISTING_MIN_MS` (default 2000 ms; it was 1 s). A list that finds a listing behind still builds it before answering, as before, so `GET /v2/runs` shows no older status, cost or title; a list made between a working run's commit and its next rebuild builds that run's listing itself. `GET /v2/runs/{id}` and the timeline read the run itself and do not change.
- A run that ends is not throttled: its final listing is built in the next pass, ahead of every run still working.
- A start no longer rebuilds the listings of runs whose learning waits for the owner's OK unless that agent's learning changed since the last start. The server keeps a fingerprint of each such agent's workflow statuses in the `run_listing_folders` setting. With no setting, or learning it cannot read, it rebuilds them as before.
- A value of either variable that is not a number of milliseconds, 0 or more, stops the start and names the variable.
