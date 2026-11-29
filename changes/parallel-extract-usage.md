---
packages: @parcha/agentrun-web
kind: fix
---
A keyed Parallel extract is charged the URLs Parallel's own `usage` says it billed, at its list price, never above the hold. Parallel bills no URL it lists in `errors`: for a page it could not read (a PDF, say) it answers 200 with no results, the URL in `errors`, and an empty `usage`. Such a `web_fetch` read nothing but was booked $0.001 all the same; it now books nothing. An extract whose answer has no `usage` field, or one this server can't be sure of (a SKU it doesn't know, a count that isn't whole), is charged the hold as before: an unknown is never free. A search is charged as before. `parallelChargeOf` is exported beside `parallelFeeOf`.
