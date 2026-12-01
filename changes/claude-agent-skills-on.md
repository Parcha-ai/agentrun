---
packages: @parcha/agentrun-serve
kind: fix
---
claude-agent runs with skills again on a server that serves others. An agent with skills saves, starts and claims there as anywhere, with the guards its adapter always sets: no settings sources (no `.claude/` folder or settings file in the workspace loads a skill or a hook), every hook off, a skill's shell injection off, the CLI's own reads of absolute paths denied, and each SKILL.md cut to its name and description. The arguments the model's Skill call hands a skill stay only on a server that serves its owner alone.
- A skill whose SKILL.md declares `hooks` in its front matter is refused at an agent's save (422, on `definition.skills`), on a template's apply and its dry run. AgentRun runs no skill hooks; the launch still strips them from a skill saved before this check.
