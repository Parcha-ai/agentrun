---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
A run whose answer OpenAI refuses on a safety policy (error code `cyber_policy` or `bio_policy`) now fails `moderated` on every harness, not only Codex, in the content-filter words: "The model provider stopped this answer (its content filter). Rephrase the request, or try another model." Before, a pi or opencode run failed `run_failed` in OpenAI's own text, which tells the reader to apply for an OpenAI access program. The codes are one list in the kernel, `PROVIDER_REFUSAL_CODES`, read three ways:
- the model proxy ends the turn as a content-filter stop when a Responses stream ends `response.failed` with one of those codes (codex and opencode, through the kernel's `responsesFiltered`);
- the model proxy does the same for a 400 whose body has one, whatever the harness's policy (`providerRefusalOf`), and a pi run's timeline reads that answer in its own words, so the run ends moderated too;
- agentrun-serve reads pi's end, pi-ai's `<code>: <message>`.

The refused request is not asked for again. A side call's refusal is still left to its client. Any other failed answer goes through as before.
