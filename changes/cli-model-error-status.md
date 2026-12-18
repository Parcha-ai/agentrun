---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude, @parcha/agentrun-client
kind: fix
---
A CLI harness's run (claude-agent, codex, opencode, and a harness module's) whose model request failed with an HTTP status now fails as `details.reason` `model_error`, with `details.status` and `details.model`, as a pi run does. Before, it failed as `harness_error`, and on a model its provider does not serve with no status at all: the model proxy ends such a run in AgentRun's words, `the model provider does not serve <model> (HTTP 404): name a model it serves`, and the status is now read from them. Those words are unchanged. On claude-agent, a turn the Claude CLI ended on a failed API request whose words name no status (its "There's an issue with the selected model (…)" for a 404) now starts with the status its result reports, `API Error: 404 …`. A CLI's error with no status stays `harness_error`.
