---
packages: @parcha/agentrun-kernel
kind: feature
---
A session's appends that queue while one of its commits is in flight now go to the store as the next commit, together and in call order, instead of one commit each. Tool calls running side by side share a store round trip: eight effects started at once against a store that takes 40 ms per commit made 16 commits in about 650 ms, and now take about 90 ms.
Only the kernel's own records (submissions, effect starts, ends and retries, blob pieces) share a commit, up to 64 records and 1 MB of JSON; an append of any other record, or a larger one, goes as a commit of its own, as before. A shared commit the store refuses is written again one append at a time, so an append fails only for its own records; if the store had written it after all (a lost answer), its records are in the log twice, which these records fold the same as once. A fence refuses every append in the commit, as before, and a halted drive writes nothing again.
