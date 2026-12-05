---
packages: @parcha/agentrun-serve
kind: feature
---
With tracing on (an OTLP endpoint, or `SENTRY_DSN`), the server traces each API request it answers: one root server span per request, named by the method and the route's template (`GET /v2/runs/{run_id}`), never the path, with `http.request.method`, `http.route`, `http.response.status_code`, `agentrun.operation` and `agentrun.request_id`. A 5xx is an error span with `error.type`; a 4xx is not. A server with no runner beside it now sends traces of its own. The MCP endpoint, the owner's session read and a share host's API (`/r/v2/shares`) are traced too. Health and liveness probes (a share host's among them), and requests no route matched, make no span. `OTEL_TRACES_SAMPLER` decides each request alone, and a stop flushes the spans still batched.
