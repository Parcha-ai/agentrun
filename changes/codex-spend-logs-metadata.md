---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
A codex run on serve's model gateway now sends the run, turn and attempt with every model request as LiteLLM's spend-logs metadata (`x-litellm-spend-logs-metadata`), as pi and claude-agent runs already do. Before, the codex adapter dropped the headers the provider carried, so none of a codex run's requests named its attempt. A host that splits a cut attempt's spend from a turn's billable spend could not split a codex turn with more than one attempt. `CodexProvider` takes `headers`: the session's model proxy and its side calls send them after Codex's own, so Codex can neither set nor override them, and they never reach Codex's process. A header the proxy can't send is refused when the adapter is made.
