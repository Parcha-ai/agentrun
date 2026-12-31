---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
A server's own computers can be ended before it is taken down. With `AGENTRUN_END_OWN_COMPUTERS=1`,
`agentrun-serve end-computers --made-since TIME` ends the computers this server made since that time, and no other
server's. It is for a server that is being taken down for good. One holding unsaved files is left unless `--even-unsaved`
is given, and an agent's own unless `--agents-own` is. A hosted provider's and Orgo's listings now say when each computer
was made (not E2B's, whose time is the last start).
