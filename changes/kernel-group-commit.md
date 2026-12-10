---
packages: @parcha/agentrun-kernel
kind: feature
---
A session's appends that queue while one of its commits is in flight now go to the store as the next commit, together and in call order, instead of one commit each. Tool calls running side by side share a store round trip: eight effects started at once against a store that takes 40 ms per commit made 16 commits in about 650 ms, and now take about 90 ms.
A group holds at most 64 records and about 1 MB of serialized data; a larger append goes alone. A shared commit the store refuses is read back from the store: all of it there (a lost answer) succeeds for every append in it and the drive takes the store's log; none of it there is written again one append at a time, so an append fails only for its own records; anything else, or a read that fails, restarts the drive. A fence refuses every append in the commit, as before.
