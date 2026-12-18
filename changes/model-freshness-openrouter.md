---
packages: repo
kind: ci
---
The model freshness job (`.github/workflows/model-freshness.yml`) runs every day instead of every week. Its source is now OpenRouter's public model list, read with no key and checked first, against the pinned pi-ai catalog. The issue lists:
- each chat model OpenRouter listed in the last 8 days, from a vendor serve's catalog covers, that the catalog lacks under any spelling of its id, with its list price per 1M tokens and a link to its page;
- free or preview listings (an id ending `:free`, or a price of 0) on a line of their own, never as a price mismatch;
- each catalog model OpenRouter will stop serving, with its expiration date;
- each catalog model OpenRouter prices otherwise, with both prices per 1M tokens.

OpenRouter's answer is read in the job with no secrets, next to npm's latest pi-ai. It is checked twice: there, and again in the job that writes the issue. A malformed answer is refused whole, and a failed read keeps the issue open with the failure. The vendor and gateway checks are unchanged: without their secrets, they report "not checked".
