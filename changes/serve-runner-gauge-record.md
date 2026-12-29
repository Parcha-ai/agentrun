---
packages: @parcha/agentrun-serve
kind: fix
---
A runner's `runner_gauge` line is now a log record at INFO where logs are sent over OTLP, so a held event loop (`loop_delay_ms`) shows in the logs backend, not only on the runner's stdout. It is one record a minute per runner, about 200 bytes. The renew keeper's lines were already records: `state=ready` at INFO when it starts, `state=error` and `state=kept` at WARN.
