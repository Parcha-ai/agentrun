---
packages: @parcha/agentrun-serve
kind: fix
---
Log structured provider error fields (HTTP status, error type or code, model name, and request id, each redacted and bounded) on Pi turn-failure log lines instead of `no error given` or provider free text, and log a fixed message when a model request fails without giving a status or code.
