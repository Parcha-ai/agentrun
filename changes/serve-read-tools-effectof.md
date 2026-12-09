---
packages: @parcha/agentrun-serve
kind: fix
---
Serve now tells the workflow engine that `web_fetch`, `web_search`, `pdf_pages` and `llm` only read, in workflow runs and in learned workflows. When a branch fails while one of these calls is in flight, the run's failure no longer says its siblings' effects are uncertain or asks you to reconcile them. Every other tool, and every MCP tool for now, stays a write. Serve's run journal does not yet support taking back a read's admission, so a run resumed after its process died mid-read still refuses to repeat that call until it is reconciled.
