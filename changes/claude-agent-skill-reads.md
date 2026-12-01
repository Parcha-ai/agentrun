---
packages: @parcha/agentrun-harness-claude
kind: fix
---
A skill's text no longer makes the claude-agent CLI read files from its host. The CLI reads every `@path` it finds in a skill as the skill loads, both in the SKILL.md and in the arguments the model hands the Skill tool, and puts the file into the model's context. The harness now hands the CLI a Read deny for every path (`permissions.deny: ["Read(//**)"]`), so none of those reads happen. Skills are still listed and still load, and their other files are read with `read_skill_file` as before.
- The model's Skill arguments are dropped by default: a call loads the skill by name. A skill written for `$ARGUMENTS` gets an empty value. A host whose disk belongs only to its owner can keep the arguments with the adapter's new `skillArgs` option. The Read deny applies either way.
- The deny covers the session's own folder too. On the pinned CLI a deny wins over any allow, so an `@./file` in a skill is not read either.
- Live tests on the pinned CLI cover each case and run in CI under `AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY=1`, so a CLI pin bump reruns them, and they fail rather than skip when the CLI is missing or different.
