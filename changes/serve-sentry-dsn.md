---
packages: @parcha/agentrun-serve
kind: feature
---
`SENTRY_DSN` sends errors, traces and logs to one Sentry project. A fault the server did not answer on purpose becomes an issue, tagged `service` (`OTEL_SERVICE_NAME`, else `agentrun`), `where` and its route (a share's id masked): a request's or an MCP call's error that the log prints with its stack and answers with a 5xx. So does a crash of the runner or server process. A crash's exit waits at most 2 s for its issue.
With no OTLP endpoint of its own, the server reads the DSN's OTLP endpoint and `x-sentry-auth` header from it, for traces and logs. These go into a view of the environment that is never written back, so no process the server starts holds the header. Errors, traces and logs share one environment: `SENTRY_ENVIRONMENT`, else `deployment.environment.name`, else `production`.
Issues are sent with `@sentry/core` alone (MIT): no global handler without a DSN, no instrumentation, no OpenTelemetry provider. Every string in an issue is cut by the runner's redactor. The DSN's key is held and cut like an OTLP header value, and `SENTRY_*` variables are never handed to a run. Unset, nothing of Sentry loads. `agentrun-serve sentry-check` sends one test issue the way a fault goes and says whether Sentry took it, to prove a DSN where the server or a runner runs.
