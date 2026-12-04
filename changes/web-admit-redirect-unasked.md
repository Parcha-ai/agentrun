---
packages: @parcha/agentrun-web
kind: fix
---
With `WebConfig.admit` set, a direct read whose guard followed a redirect to a host it never admitted (a guard whose fetch ignores `beforeRedirect`, as `@parcha/pi-browser`'s `publicFetch` did before 0.1.0-beta.118) now comes back refused, its page unread. The receipt's try carries the failure `refused`/`ADMIT_SKIPPED`, and its words name `beforeRedirect` and that version. The check runs when the page is read, not when the web is created, because a guard's fetch is often a wrapper whose handling of `beforeRedirect` cannot be seen from outside. A guard that asks `beforeRedirect` reads as before.
