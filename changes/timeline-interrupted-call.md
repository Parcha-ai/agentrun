---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run's timeline now says when a tool call was cut off before it ended, by a stop or a cancel of the run or because the process running it ended: its `tool_result` row carries `interrupted: true`. Such a call did not fail by itself, so a client can show it apart from one that did. Its `summary` now ends "interrupted" where it read "failed: " and the call's last output, which is still in `tool_result_preview`. Its `tool_status` stays as it was, `failed` (null on a call the run's end closed), and a call that failed by itself, was refused or finished never carries the field. The same on every harness. What is stored and what the model is told are unchanged, and runs recorded before this release show it too.
