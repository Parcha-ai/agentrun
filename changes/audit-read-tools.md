---
packages: @parcha/agentrun-serve
kind: fix
---
Shadow audits now run for agents whose built-in tools only read. The audit decided which built-ins read by the list a check's replay uses, which leaves out the file `read` tool, so an agent granted `read` (the `inbound-lead` template's `read`, `web_search`, `web_fetch`, for one) was never audited and its promotions read said "audits off: read can write". The audit now has its own list of built-ins that change nothing outside the run: `read`, `web_fetch`, `web_search`, `pdf_pages`, `llm`, `email_search`, `email_read` and `calendar_events`. Such an agent's served runs are now drawn for audits, and each drawn run's shadow is billed as learning cost, as for any audited agent. Any other built-in still turns audits off, MCP tools are still read by their `readOnlyHint`, and a check's replay is unchanged.
