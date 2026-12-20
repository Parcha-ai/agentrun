---
packages: @parcha/agentrun-serve
kind: fix
---
A pi run whose answer Anthropic refuses on the Messages API (`stop_reason: "refusal"`), explained in the provider's own words, now fails `moderated` in the content-filter words, as an unexplained refusal and a safety-policy refusal already did, instead of `run_failed` in the provider's text. The explanation has no fixed form and no code, so the run's end is read from pi's refusal stop on the turn's newest answer, never from those words: its turn ends in the kernel's `CONTENT_FILTERED`, and the provider's words stay on the Timeline's error row.

The refused request is not asked for again, and no other model is tried. Any other failed answer, such as an overloaded provider, goes through as before.
