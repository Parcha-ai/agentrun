---
packages: @parcha/agentrun-web
kind: fix
---
`@parcha/agentrun-web` names `@parcha/pi-browser` as an optional peer, `>=0.1.0-beta.118`: the first release whose `publicFetch` asks `beforeRedirect` before it follows a redirect. With an older pi-browser as the guard, a `WebConfig.admit` was never asked about a redirect to another host, so the redirect skipped the host's budget. A caller who passes a guard of its own is unaffected.
