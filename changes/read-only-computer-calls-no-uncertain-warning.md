---
packages: @parcha/agentrun-serve
kind: fix
---
A run's timeline no longer warns "Computer call outcome uncertain. Check what took effect before retrying." when an unfinished, timed-out or dropped computer call only reads (such as `process.list` still open after `process.start` answered). Refused reads and unknown outcomes on mutating or unrecognized methods still warn, and the tool call's record still marks an open call `unfinished`.
