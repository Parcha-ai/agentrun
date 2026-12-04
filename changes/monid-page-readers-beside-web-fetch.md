---
packages: @parcha/agentrun-serve
kind: fix
---
Parallel's and keenable's page readers on monid (`parallel/extract`, `keenable/v1/fetch`) now count as `web_fetch`'s work, as `exa/contents` does, in the table of monid endpoints that do a built-in web tool's work (`info.x-agentrun-serve.monid_web`). A run with `web_fetch` on is no longer offered them, also when `web_search` is denied, and a save that grants one beside `web_fetch` gets a `built_in_web` warning. Beside `web_search` alone they are kept and no longer warned of as searches. Every other Parallel and keenable endpoint is still `web_search`'s.
