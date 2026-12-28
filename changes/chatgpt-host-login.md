---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun-kernel, @parcha/agentrun-harness-codex
kind: feature
---
**A Codex run can use a ChatGPT login its host supplies.** `model_access` takes `provider: "chatgpt"` beside `"claude"`: the run's agent names a `chatgpt/<model id>` model on the `codex` harness, and the launch hook's `model_login` question asks for an OpenAI access token, sealed as a Claude one is.
- The token stays in the run's own model proxy. Codex never holds it, and the run never falls back to a model key, a gateway or this server's own ChatGPT sign-in, none of which it needs.
- A token near its end is replaced before the next request. One OpenAI refuses is asked for again once, and the same request goes out on the new one; a second refusal ends the turn with `model_login_token_refused`.
- `GET /capabilities` lists the providers taken now in `features.model_login_providers`. A server whose runners include one of an earlier release leaves `chatgpt` out and answers such a start with a retryable 503. So it does a message to such a run, a raise of its cap, an approval's answer and an attach that wakes it, so no earlier runner claims a later turn it can't run.
- A plan's limit stops the turn and not the run, as on a Claude login: `pending.reason` `model_login_plan_limit`, with `resets_at` when OpenAI gives the time. HTTP 403 and an unavailable model have codes of their own. When OpenAI reports the limit in the middle of an answer, Codex is sent the run's words in place of OpenAI's error event.
- Such a run moves to a model key with a message and back to its login with another, as often as its host asks; `model_payer.moves` lists each move. A request leaves out the reasoning OpenAI sealed for the other payer. A Claude login's run still moves once.
- `AGENTRUN_LOGIN_EGRESS=required` can't hold Codex's network yet, so a server or runner with it refuses a ChatGPT login's run.
- A provider policy may give `finalEvent`, the event a stream's client is sent in place of a plan's limit that `planRefused` has words for. Without it such an event passes as it came.
- The model proxy's `credentialRefused` hook may return another credential, and the proxy sends the refused request once more on it. A `CredentialUnavailable` thrown with `endsTurn` is the request's final answer in the host's words. A hook that returns nothing works as before.
