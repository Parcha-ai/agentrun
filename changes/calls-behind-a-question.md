---
packages: @parcha/agentrun-serve
kind: fix
---
When a runner is lost while a call beside a question to the person still runs, the next runner now finishes the answer's other calls before the run waits. Before, a call that had not started yet was missing from the run until the person answered.
