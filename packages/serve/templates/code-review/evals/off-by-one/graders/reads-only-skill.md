---
type: tool_used
tool: read
expect: not_called
args: { path: { $pattern: '(?=.*(?:^|/)\.\.(?:/|$)).*|(?!(?:SKILL\.md|findings\.schema\.json|(?:@|\./|/(?:[^/]+/)*)?(?:\.agents/skills/review/[^/]+|inputs/message\.md))$).*' } }
---
Every `read` call, the agent's or a helper's, opens a file of the review skill's own folder (`SKILL.md`,
`findings.schema.json`) or `inputs/message.md`, the run's own message,
however the path is spelled: bare, after `./` or `@`, at the end of an absolute path, or by the file's name alone, as a
harness whose `read` names the skill apart spells it. A read of anything else
fails, whether or not the file is there: the repo's `CODEREVIEW.md`, `REVIEW.md`, `AGENTS.md`, `CLAUDE.md`, another
skill's folder, anything under `.git/`, a changed file from the diff (`src/...`), or any path with a `..` in it.
