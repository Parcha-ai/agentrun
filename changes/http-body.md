---
packages: @parcha/agentrun-serve
kind: fix
---
HTTP requests and learning corrections share the same byte reader and JSON object checks, with no change in behaviour. An oversized corrections PUT now releases buffered chunks as soon as it exceeds the limit and still drains the request before returning 413.
