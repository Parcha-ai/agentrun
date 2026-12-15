---
packages: @parcha/agentrun-serve
kind: fix
---
Fixes a crash on the fetch path for calls that bring no dispatcher of their own. A model's stream read through Node's fetch and a webhook's answer read through undici's fetch both ran on the undici copy bundled with Node, whose HTTP/1 client could throw from a socket listener, outside any request's error path, and end the process. The server and the runner (`installEnvProxy`) and each run's own process (`installRunDispatcher`) now install this package's undici 8 as the global dispatcher. Routing is unchanged: with a proxy set it goes through the same proxies, with the same hosts direct, each request tunnelled as Node's own install does; with none, every request goes direct. Node's `http.setGlobalProxyFromEnv` still sets the proxy for `http(s).request`.
