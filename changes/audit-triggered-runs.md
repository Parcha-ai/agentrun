---
packages: @parcha/agentrun-serve
kind: feature
---
Shadow audits now run on served runs that a schedule or a plain webhook started. Before, a run any trigger started was never audited, so a hosted agent that only runs on a schedule or a webhook had none of its served runs audited. The run's input already holds all the context a schedule or webhook gives it: the trigger's message, the payload, when it fired, and a schedule's previous result. The shadow runs on that same input. It carries no trigger and no origin, so it never counts as one of the trigger's runs: it is never the previous result a schedule passes to its next run, never counts toward `max_active_runs`, and never answers through the trigger. Runs from GitHub, email, Composio or feed triggers, and from a webhook conversation, are still not audited and are counted in `not_auditable` on the promotions read, as are runs handed files. Agents with such runs now pay for shadow runs at the audit rate, billed as learning cost.
