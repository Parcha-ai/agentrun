---
packages: @parcha/agentrun-kernel
kind: feature
---
A session's appends that queue while one of its commits is in flight now go to the store as the next commit, together and in call order, instead of one commit each. Tool calls running side by side share a store round trip: eight effects started at once against a store that takes 40 ms per commit made 16 commits in about 650 ms, and now take about 90 ms.
A group holds at most 64 records. A shared commit the store refuses fails every append in it with the store's error and is not written again, since only a fence promises that nothing was written.
