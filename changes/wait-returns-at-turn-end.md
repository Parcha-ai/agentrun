---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: fix
---
`agentrun runs wait`, `runs message --wait` and `runs start --wait` now return when a turn ends on a run that a Codex or Claude Code terminal keeps open between turns. Before, the run read `working` and `idle` with `result: null`, so the wait never returned. The server now writes one journal entry when the run starts to hold for its attached terminal, and serves that turn's answer as `result` (`output` null, `final_answer`) while the run is `working` and `idle`. The CLI prints it, exits 0, and says on stderr that the run stays open. The timeline long poll wakes for it. The result is null again once the next turn starts, and for a run no runner holds. `race` and `team` keep waiting for a run's own end.
