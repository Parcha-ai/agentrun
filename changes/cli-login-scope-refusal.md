---
packages: @parcha/agentrun
kind: fix
---
`agentrun login` and `agentrun login --share` no longer answer a token the server knows but refuses its check (403) with the words for a secret write ("A secret is saved, replaced or removed only from the owner's signed-in session in the console"). They now say the token lacks the scope the check needs and name it from the server's answer (`details.required_scope`, as hosted AgentRun sends `experts:read or agentrun:deploy`). A scope is named only when it is plain and holds no piece of the token; otherwise the CLI says the token is not allowed the check and names none. A 403 on a secret write keeps its words. The exit code stays 4 and nothing is written.
