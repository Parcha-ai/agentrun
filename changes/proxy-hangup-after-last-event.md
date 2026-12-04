---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex
kind: fix
---
A Codex request whose answer reached Codex whole is booked as answered, not as stopped. Codex hangs up once it has read the completion event, while OpenAI may still hold the stream open. The model proxy then read the hang-up as a stop, and logged "the request did not complete: This operation was aborted" for every request. A priced request was still booked at its usage. An unpriced one (a ChatGPT plan's, a model with no price) was booked as stopped, with the bytes it streamed. Neither kind kept the turn's facts or the billed input that bounds the session's next request.

A provider policy may now say which line opens an answer's last event (`ProviderPolicy.ends`, read from each line's start). Once that event has ended, a hang-up is no stop. The Codex policy names `response.completed` and `response.incomplete`. A hang-up before the last event, and any hang-up under a policy without `ends`, is still a stop. A failed response is still read as before.
