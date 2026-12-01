---
packages: @parcha/agentrun-serve
kind: fix
---
claude-agent hands a skill the arguments from the model's Skill call (its `$ARGUMENTS`) only on a server that serves its owner alone, decided by the same rule as the rest of the server (`serves-others.ts`). A runner apart from its server keeps them only with a verified, fresh answer from that server saying it serves no one. Everywhere else the skill loads by its name alone. The CLI's Read deny applies either way.
