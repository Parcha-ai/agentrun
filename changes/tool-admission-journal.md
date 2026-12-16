---
packages: @parcha/agentrun-serve
kind: feature
---
Keep a durable record of ordered tool calls, one-use dispatch claims and outcomes for protected runs. A lost response after dispatch requires reconciliation. The feature stays off until a sender supports it. Postgres adds empty tables that older builds ignore. SQLite adds them on server open.

Migration `0049_tool_admission.sql` (expand).
