---
packages: @parcha/agentrun-harness-codex
kind: fix
---
A Codex run whose answer OpenAI refuses on a safety policy now fails `moderated` with the content-filter words ("The model provider stopped this answer (its content filter). Rephrase the request, or try another model."), as a content-filter stop does. Before, it failed `run_failed` with OpenAI's own text, which tells the reader to apply for an OpenAI access program. Such a refusal comes as error code `cyber_policy` or `bio_policy`, either on a stream that ends `response.failed` or on a 400's body. The model proxy reads that code, never the words, and ends the turn after the one refused request. A side call's refusal is still left to Codex. Any other failed answer or 400 goes through as before.
