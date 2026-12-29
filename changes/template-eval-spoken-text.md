---
packages: @parcha/agentrun-serve
kind: feature
---
A template eval's fake MCP server can answer a voice job with the text the run sent. A fixture's result may hold `{"$spoken": "<request_id>"}`, and the fake puts character timestamps there that spell the `input.text` of the call it answered with that request id, in the same run. Before, a fixture's timestamps were fixed when it was written, so they never matched a script the agent wrote itself. A request id the run sent no text under gets a tool error naming it, and a marker of a wrong form fails the case when it is read. A fixture without the marker is answered as before.
