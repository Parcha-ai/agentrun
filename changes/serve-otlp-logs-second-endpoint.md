---
packages: @parcha/agentrun-serve
kind: feature
---
`AGENTRUN_OTLP_LOGS_ENDPOINT` sends the server's and the runner's log records to a second OTLP/HTTP endpoint (its `/v1/logs`) as well, beside the backend `OTEL_EXPORTER_OTLP_*` or `SENTRY_DSN` names, which keeps its records, its headers and the traces. Until now an operator who wanted the logs in a collector of their own had to set `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, which also stops the DSN's endpoint for traces. The second endpoint turns logs on by itself, follows `OTEL_LOGS_EXPORTER=none` and `OTEL_SDK_DISABLED`, takes the same endpoint rule, and gets no header: while `OTEL_EXPORTER_OTLP_HEADERS` or `OTEL_EXPORTER_OTLP_LOGS_HEADERS` is set (the OpenTelemetry exporter sends those to every endpoint) it is off, said once. A run's environment never holds the variable.
