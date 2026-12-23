---
packages: @parcha/agentrun-serve, @parcha/agentrun-web
kind: feature
---
`web_search` and `web_fetch` can run on DeepSeek's search and fetch APIs. Save a key as "DeepSeek Search & Fetch" on Settings → API Keys (or set `DEEPSEEK_SEARCH_API_KEY`), then pick it for either tool. `auto` never picks it. Each call is booked at DeepSeek's list price, $0.00075, and one that fails or finds nothing at $0. The key is apart from `DEEPSEEK_API_KEY`, the model key.
