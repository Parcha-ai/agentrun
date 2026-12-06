---
packages: @parcha/agentrun-serve
kind: fix
---
A run's usage, cost and booked-cost heal now build after their store snapshot has closed. Each one used to hold a store transaction open while it walked the run's whole journal, so on a long run a single usage or cost request kept a connection busy for the whole CPU-bound build. They now read what they need inside the snapshot, commit, and build from those reads, the way the run view and timeline already do. If a build reaches for a read it did not take ahead, it falls back to building inside a snapshot and logs `read_ahead_missed`. The results are byte-equal to the old path over the test corpus.
