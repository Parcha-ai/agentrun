---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve, @parcha/agentrun-harness-codex, @parcha/agentrun-harness-claude
kind: feature
---
Under a spend cap, the first model request of a run that another process takes up is held at what the last answered request was billed, plus everything added since, when it carries that request's whole input unchanged. The runner's records keep the count of a request's input items and a hash of them for this, never their text. A changed history, another model or no such record leaves the request at its own count. The `input bound` log line says `by: "recorded"`, and is now also written, with `refused: true`, for a request the cap refuses.
