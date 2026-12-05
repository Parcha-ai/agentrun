---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
A codex or opencode run on serve's model gateway now sends the run, turn and attempt with every model request as LiteLLM's spend-logs metadata (`x-litellm-spend-logs-metadata`), as pi and claude-agent runs already do. Before, both adapters dropped the headers the provider carried, so none of their requests named its attempt. A host that splits a cut attempt's spend from a turn's billable spend could not split such a turn with more than one attempt. `CodexProvider` and `OpenCodeProvider` take `headers`: the session's model proxy and its side calls send them after the CLI's own, so the CLI can neither set nor override them, and they never reach its process. A header the proxy can't send is refused when the adapter is made.
