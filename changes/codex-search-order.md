---
packages: @parcha/agentrun-harness-codex
kind: fix
---
On Codex, a search the provider runs inside the model's request (`webSearch: "live"`) now comes on the live events and the host's record between the words the model said before it and the words it said after it, in the order Codex sends them. Before, the search's call was written only after a flush, so words the model said after the search could come first: a host that builds a turn's record from the live events wrote them as words before a call, and a turn that answered after a search could read as one that said nothing after its last call. Words that follow a search now wait for its call and row to be written. `test/fixtures/codex-web-search-order.json` records the pinned Codex 0.172.0 sending a search's items in the provider's order.
