---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
A race in the console is judged, two ways, and every lane shows its final answer under its timeline once it ends.
- The quick judge starts on its own when every lane has ended. It is a workflow of two Jev decisions over the lanes' final answers, blind (each lane is a letter): a `sift` scores each answer 0 to 2 on correct, grounded (its claims tied to a source it names) and complete, and a `pick` chooses the best, with each answer's chance of being it. It answers in seconds, for well under a cent.
- The deep judge runs when asked, on a harness and model picked beside the button (Claude Code on an Opus model where it runs). It is an agent that reads every lane's whole run (the run's export, given to it as files, blind) and returns a schema-checked evaluation: each lane scored 1 to 5 on correct, grounded, complete and efficient, its strengths, its issues by severity with the record row that shows each, a ranking, a winner and a written report. It runs live under the race, like a lane, and can be asked again.
- Both show as a scorecard: the winner, a table of scores, each lane's findings and the report, with each letter shown as its lane's harness and model.
- A judge is a run with the race's label and a `role` label (`quick-judge` or `deep-judge`); its `blind.<letter>` labels say which lane each letter was. `agentrun race show` lists lanes only and leaves a race's judges out.
