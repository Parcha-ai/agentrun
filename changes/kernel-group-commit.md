---
packages: @parcha/agentrun-kernel
kind: feature
---
A session's appends that queue while one of its commits is in flight now go to the store as the next commit, together and in call order, instead of one commit each. Tool calls running side by side share a store round trip: eight effects started at once against a store that takes 40 ms per commit made 16 commits in about 650 ms, and now take about 90 ms.
A shared commit the store refuses is written again one append at a time, so only an append whose own records are refused fails; after a fence every append in it is refused, as before.
