---
packages: @parcha/agentrun-serve
kind: feature
---
A message to a run can bring files. Start the server with `AGENTRUN_MESSAGE_FILES=1` (off otherwise, and such a message is a 501): `POST /v2/runs/{run_id}/messages` takes `file_ids`, uploads checked as a run's own are at its start. The runner copies them into the run's workspace at `inputs/<message_id>/` before the agent reads the message, which then ends with their paths and sizes. If a file can't be copied, or the copy takes longer than two minutes, as very large files on a slow disk can, the message is refused and the run's `refused_messages` says why; a stop or a cancel sent meanwhile does not wait for the copy. `features.messages.files` says whether the server takes them: it is false, and such a message is a retryable 503, while a runner that does not know the field is there. While the server checks messages (`features.message_check`), files come with a server token's messages alone.
