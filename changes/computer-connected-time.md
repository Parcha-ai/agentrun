---
packages: @parcha/agentrun-serve
kind: feature
---
A computer's record on `GET /runs/{run_id}/usage` says when this server's connection to it first stood: `connected_at` (`runusage/14`), beside `started_at` and `ended_at`. It is null for a computer that was made and never reached, written once, and left out for a computer made by an earlier build, which did not keep it.

Migration `0052_computer_connected_at.sql` (expand).
