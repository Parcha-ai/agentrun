---
packages: @parcha/agentrun-serve
kind: feature
---
A call that a stop or a cancel of the run cut says so: its `interrupted` `tool_result` row also carries `stopped: true`,
for the run's own calls and its sub-agents' rows alike, so a client can tell it from a call that failed, or that a lost
process or a restart cut, without reading its words. A sub-agent cut by a stop also reads "Stopped before it finished."
in its row. Rows written before this carry no mark.
