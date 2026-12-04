---
packages: @parcha/agentrun
kind: fix
---
`agentrun deploy` no longer waits on its optional reads one after another. The workspace read (capabilities, then `GET /caller`) now goes out alongside the plan, after the upload. A folder's deploy onto an agent it already knows (its lock's, or `--agent`'s) also reads that agent's console page alongside the apply. On a hosted target that saves about one round trip each, roughly 0.5 s per deploy plus 0.5 s when the agent is known. What a deploy prints, writes and answers is unchanged. The upload is still the first request, so a deploy refused there sends nothing more. A plan the target refuses may now have read the workspace beside it, and nothing beyond that read is sent. `--pause-source` still pauses the source's schedules before the console read.
