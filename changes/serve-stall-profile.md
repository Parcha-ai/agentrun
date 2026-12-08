---
packages: @parcha/agentrun-serve
kind: feature
---
A server whose event loop is held names the code that held it: a `server_stall_profile` line with the three busiest functions of a 10 s CPU profile, taken from a worker thread once the loop is held for 500 ms, at most once in 10 minutes. `AGENTRUN_STALL_PROFILE=0` turns it off.
- In the log records sent over OTLP, a field that measures something (`*_ms`, `*_mib`, `*_pct`, `in_flight`) is a number, not text, so a backend can chart `loop_p99_ms` or alert on `held_ms`. Every other field stays text.
