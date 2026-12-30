---
packages: @parcha/agentrun-serve
kind: feature
---
A server writes one log line with its own id at each start (`event=server_id server=…`): the id that its computers carry as the label `agentrun.run.server` and that the names of its disks hold. In an account that several servers share, the logs say which one made a computer.
