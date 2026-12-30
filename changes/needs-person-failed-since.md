---
packages: @parcha/agentrun-serve
kind: feature
---
Add `failed_since=<time>` to `scope=needs_person` on the runs list or an agent's runs list (`runfailedsince/1`) to leave out failed runs that ended before that instant. Questions, approvals, pauses, broken turns, escalations and completed runs with a missed wake stay, whatever their age. The time is an RFC 3339 date-time with its zone, and a page's cursor holds it.
