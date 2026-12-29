---
packages: @parcha/agentrun-serve
kind: feature
---
Keep a durable record of ordered tool calls, one-use dispatch claims and outcomes for protected runs. A lost response after dispatch requires reconciliation. The feature stays off until a sender supports it. Postgres adds empty tables that older builds ignore. SQLite adds them on server open.

After a batch claim the dispatch marker records consumption only. Check each item’s receipts for progress. An ambiguous or interrupted batch stays pending for reconciliation and cannot be sent again.

Migration `0049_tool_admission.sql` (expand).
