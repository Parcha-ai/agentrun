---
packages: @parcha/agentrun-serve
kind: fix
---
An `agentrun agy` run that lived through a redeploy comes back clean. Before, its conversation came back with "⚠ Invalid Project · The project associated with this conversation is no longer valid. Use /fork to continue in a new project." Prompts still worked, but the warning told the person to fork. agy creates its default project once, in `.gemini/config/projects`, and marks that step done in its state file. The runner kept the state file across claims but not the project, so the restored home never got the project back. The run's kept agy state now includes its projects and its default project id. It still leaves out the rest of `.gemini/config`, where the MCP config holds the claim's tokens.

A resumed agy conversation also no longer opens with `warning: ignoring --agent "pane" because we are resuming an existing conversation`. agy keeps the agent a conversation began with, so the runner now passes `--agent` only to a new conversation.
