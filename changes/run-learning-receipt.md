---
packages: @parcha/agentrun-serve, @parcha/agentrun, @parcha/agentrun-client
kind: feature
---
Every settled run of a learning agent says what learning did on it: `GET /runs/{id}` gains `learning_receipt`, `{ text, items }`, one line a person reads ("Learned 1 correction. 17 more runs until I write my workflow.", "Served by my workflow `triage`: $0.04 instead of $0.61 by hand.", "My workflow `triage` is held: 3 of 10 audits disagreed; recompiling.", "Learning is off for this agent.") and the facts it is made of (`corrections_added`, `workflow_compiled`, `workflow_served`, `workflow_handed_back`, `workflow_called`, `workflow_checking`, `workflow_held`, `runs_until`, `learning_cost_usd`, `dropped`, `off`).
- The server derives it from the run's own records (its learning rounds, path, workflow calls and first choice, its agent's promotion records, the money rule's two sides and `cost.learning_usd`), so it reads the same on every harness. Nothing new is stored.
- It holds counts, workflow names and dollars only, never a correction's words, an input or an answer, so a purged run leaves nothing of its content in another run's receipt.
- Null while the run is not settled, for a workflow's run, an imported run, a replay, an audit's shadow, a withheld run, and a run of an agent with no `learning` in its definition. An agent whose definition says `learning: false`, or that learns on a server whose learning is off, reads `off`.
- `agentrun runs start --wait`, `runs wait` and `runs message --wait` print the receipt's text as one line on stderr after the run, so stdout stays the run's JSON. The console shows it under the run's answer on its report.
