---
packages: @parcha/agentrun
kind: docs
---
The CLI skill has a guide for an agent that runs on a schedule and sends what it finds (`references/scheduled-report.md`): find the tools (Composio toolkits and actions included, and fal models by search in the catalogue, the fal listing or a run's own `fal` tool), make the agent with an output schema, make the schedule off, fire it once by hand, approve the first email to each recipient, hand each run the last completed run's result, then turn it on and watch for `trigger.failed`. `node scripts/generate-clients.mjs --check` holds the guide's commands and flags to the CLI, as it holds SKILL.md's. The setup skill links the guide, and says that the key the Cloud CLI's device sign-in saves starts runs too, so the first run of a deployed agent can start from the CLI.
