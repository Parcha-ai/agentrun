---
packages: @parcha/agentrun-serve
kind: fix
---
A Claude model through OpenRouter (or another translated route) that the provider refuses by status, before any answer (a 400 for a request it will not take, a 429), is now booked as refused at $0, in the provider's words, as a refusal inside its stream already was. Before, the translation sent it as an error of words alone, which the model proxy books as an answer cut short at an unknown cost: on a capped run, at the request's whole hold. Its client now reads it as Messages writes an error: a request error (`invalid_request_error`, and a 400 to a request with no stream) that Claude Code shows and does not ask again, or a rate limit. On EXPERIMENTAL panes (`AGENTRUN_EXPERIMENTAL_CODEX_TUI=1`), a Claude Code pane on such a route also answers a request with no stream whole, as JSON, as the headless harness does; before, it got the stream the translation writes, and Claude Code said the response was empty or malformed.
