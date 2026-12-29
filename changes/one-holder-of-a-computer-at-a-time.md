---
packages: @parcha/agentrun-computer
kind: feature
---
A caller that shares a Linux computer with others, one after another, can take it over cleanly. It sends its number with `holder.take` (`DaemonClient.takeHolder(number)`), and once that is answered every call and program of a lower number has ended, and that caller's later calls are `refused`.
- A connection that never sends a number is unaffected: its replies are the same, and its programs are never ended by a take. So a service started on one outlives every holder.
- `hello` does not list the method. A daemon without it answers `unsupported`.
