---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun-kernel, @parcha/agentrun-harness-codex
kind: feature
---
**A Codex run can use a ChatGPT login its host supplies.** `model_access` takes `provider: "chatgpt"` beside `"claude"`: the run's agent names a `chatgpt/<model id>` model on the `codex` harness, and the launch hook's `model_login` question asks for an OpenAI access token, sealed as a Claude one is.
- The token stays in the run's own model proxy. Codex never holds it, and the run never falls back to a model key, a gateway or this server's own ChatGPT sign-in, none of which it needs.
- A token near its end is replaced before the next request. One OpenAI refuses is asked for again once, and the same request goes out on the new one; a second refusal ends the turn with `model_login_token_refused`.
- `GET /capabilities` lists the providers taken now in `features.model_login_providers`. A server whose runners include one of an earlier release leaves `chatgpt` out and answers such a start with a retryable 503. So it does a message to such a run, a raise of its cap, an approval's answer and an attach that wakes it, so no earlier runner claims a later turn it can't run.
- The model proxy's `credentialRefused` hook may return another credential, and the proxy sends the refused request once more on it. A `CredentialUnavailable` thrown with `endsTurn` is the request's final answer in the host's words. A hook that returns nothing works as before.
