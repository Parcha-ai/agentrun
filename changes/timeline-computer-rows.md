---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run's timeline rows about its computer coming up now say what they are in `phase`: `computer_starting` as it starts to be made or connected to, `computer_ready` once it is there. A client can show the first only until the second, or say it in words of its own, without reading the summary. A ready row that says more, that the computer is the one kept while the run waited or that it replaced an earlier one, has no such field, so a client that leaves ready rows out still shows it. The rows' words and places are unchanged; rows written before this release have no field.
