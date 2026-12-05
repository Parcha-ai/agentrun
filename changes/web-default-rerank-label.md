---
packages: @parcha/agentrun-web
kind: breaking
---
`createWeb` with a `decider` and no `policy` now ranks and labels a search's results (`"rerank+label"`) where it dropped those the decider scored unlikely to be needed (`"drop"`). Every result stays, the most relevant first, each with its `relevance`. AgentRun's server already set `"rerank+label"` itself, so its `web_search` is unchanged. A library caller who wants results dropped passes `policy: "drop"`; `siftSearch` with no `policy` changes the same way. A web with no decider is unchanged.
