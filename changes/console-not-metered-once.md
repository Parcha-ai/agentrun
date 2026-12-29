---
packages: @parcha/agentrun-serve
kind: fix
---
In the console timeline, an unpriced tool's "Not metered" note now appears once per tool (at its first call) instead of repeating after every call. The server still records each call's row, so the run's trace and usage counts are unchanged.
