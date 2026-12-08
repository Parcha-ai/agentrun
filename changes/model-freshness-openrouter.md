---
packages: repo
kind: ci
---
The model freshness job (`.github/workflows/model-freshness.yml`) runs every day instead of every week, and reads OpenRouter's public model list with no key. For the vendors serve's catalog covers, its issue lists each chat model OpenRouter listed in the last 8 days that the pinned pi-ai catalog lacks under any spelling of its id, and each catalog model OpenRouter prices otherwise, with both prices per 1M tokens and a link to the model's page.

OpenRouter's answer is read in the job with no secrets, next to npm's latest pi-ai, and is checked twice: there, and again in the job that writes the issue. A malformed answer is refused whole, and a failed read keeps the issue open with the failure.
