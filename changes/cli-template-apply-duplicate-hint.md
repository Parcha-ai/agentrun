---
packages: @parcha/agentrun
kind: fix
---
`agentrun template apply` now says on stderr when it would make, or made, another agent from a template that already made one in the workspace with the same parameters. Before, it made the second agent without a word.
- A dry run whose plan would create an agent lists the agents already made from the template and gives the apply that updates the first instead: `agentrun template apply <template> --agent-id <id> --grant-all`, with your target flags.
- An apply that made one anyway (its answer warns `duplicate` on `agent_id`, naming the agent already there) names the new agent and gives `agentrun agents archive <new>` to remove it.
