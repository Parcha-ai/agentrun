---
packages: @parcha/agentrun-serve
kind: fix
---
A large MCP listing no longer freezes the server on definition saves. A save lists each server the agent grants named tools of and pins those tools, and now it cuts the credential it sent out of the granted tools alone. It used to cut over the server's whole listing, on the event loop: a few MiB of tools held the loop for seconds on every `PUT /v2/agents/{agent_id}/definition`, and a first run's pin did the same.
What a save keeps is cut as before, in every form the redaction matcher finds, and a tool no grant names is never stored, shown or pinned. A grant of a server's wildcard (`mcp:<server>/*`) keeps and cuts every tool, as before. The caps and reserved names still apply to the whole listing, and a saved server's own save, refresh and preview are unchanged.
