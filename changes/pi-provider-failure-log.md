---
packages: @parcha/agentrun-serve
kind: fix
---
Log structured provider error fields (HTTP status, error type or code, model name, and request id, each redacted and bounded) on Pi turn-failure log lines instead of `no error given` or provider free text, and log a fixed message when a provider refuses a request without giving a code.
