---
packages: @parcha/agentrun-serve
kind: fix
---
Run and archived-agent purges now wait for final usage on runs that negotiated `live_usage_v1`. A `409 run_not_final` with `details.reason` set to `usage_not_final` identifies the runs and missing sources. Retry deletion after billing completes. API-only erasure of an externally owned run still works before billing completes.
