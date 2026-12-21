---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: feature
---
A Codex run takes a message mid-turn as a steer (its facts now say `steer: true`), as Codex's own TUI expects. The message goes through the run's door and message check as before. The session writes it to its log, and the turn in flight sends it to Codex as `turn/steer` once the tool calls in flight are in, before their results go back, so the model reads it at its next step in the same turn. In code mode it reads it at the script's yield. The run's record keeps it as a steer once the model has it. A steer Codex refuses because its turn had just ended still runs before the turn ends. One that comes between turns is a turn of its own on the same claim, and a run held live between turns still takes it as its next turn. A stop drops a steer not yet sent. A steer is part of the turn it lands in: a run billed or budgeted per turn sees one longer turn where it used to see two.
