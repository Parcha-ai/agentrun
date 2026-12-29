---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
Allow fal jobs to run when a price or an input measurement is unavailable. The built-in tool, media programs and metered MCP calls reserve up to $3 per unpriced job and need at least $0.01 of budget each. If the price stays unknown, the cap counts the hold and usage shows unknown cost. A later reported charge replaces that hold once, even after a restart. On a server using its own key, fal bills the server separately. Session endpoints and the two excluded video routers are refused even without a cap.
