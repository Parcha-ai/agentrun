---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
An agent can opt in to running its promoted learned workflow's answer on the fast tier. An agent definition's `learning` takes `answer_step_down` (`true` or `false`, off by default). Off, nothing changes.
- On, once a revision is promoted and serving a run that can be audited, the server writes the same workflow with its answering step on the fast tier (the host's `AGENT_MODEL_FAST`) and nothing else changed, as the workflow's newest revision. The save is made as the run that wrote the promoted revision, so that run's purge takes both. Each promoted revision steps down once.
- The fast-answer revision is checked like any promotion: the same `agree_min`, `alone_min` and `agree_on`, on the agent's last `serve_after` runs of its own. A run a workflow answered is never an input, and neither is a run the agent answered through any revision of the workflow, unless its grade gives the known answer. Its promotion records carry `step_down: {from}`. The revision it stepped down from serves while it is checked.
- Promoted, it serves only runs its audits can rebuild. Each of its first 10 served runs is audited, and one disagreement holds it. After that, the agent's own `hold_window` and `hold_disagree` apply. Any other run, and every run once the setting is off, is served the revision it stepped down from.
- Held (by its check, its audits or a correction), the revision on the agent's model serves again, never the agent. Its text goes back to the folder and no recompile is asked. It is not tried again until a new revision of the workflow is promoted.
- Nothing is stepped down where the fast tier is the run's own model (no `AGENT_MODEL_FAST`, or the same model), where the agent can call a tool that writes, or where the run can't be audited (a trigger, an input origin, uploaded files). The claim logs why.
- The money rule is unchanged. The check's replay runs are learning spend.
- A run's `learning_receipt` adds `answer_step_down` (`served`, `checking`, `fell_back`) beside `workflow_served`, only when the setting is on. The console's Learning tab shows a "Fast answer" chip on the workflow card in the same three states.
