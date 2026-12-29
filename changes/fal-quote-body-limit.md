---
packages: @parcha/agentrun-serve
kind: fix
---
`POST /v2/fal/quote` takes a body of up to 32 MiB, so a job whose input carries its media inline (data URIs under keys such as `images`, `reference_images` or a keyframe's `url`) is priced instead of answered `413`. Every other route keeps 1 MiB. The capabilities report the quote's limit as `limits.fal_quote_max_body_bytes`; `limits.max_body_bytes` keeps its value and now means every route but the quote. A body past either limit is still read to its end and answered `413 payload_too_large`, and what was kept of it is let go as soon as it passes the limit, so an oversized body never holds more than the limit in memory. Prices are unchanged.
