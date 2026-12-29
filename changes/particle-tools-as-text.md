---
packages: @parcha/agentrun-serve
kind: fix
---
particle-1 now takes its tools as text on every route: through a model gateway (`AGENT_MODEL_BASE_URL`, any id ending in `particle-1`), direct (`particle/particle-1`), and OpenRouter as before. A pi session's request to it carries no `tools` parameter. Its tools are written into the system prompt, and the calls in its reply are read back as tool calls, with nested JSON kept. Before, a native call's field with no declared shape (fal's `run_model` `input`) reached the tool empty. The gateway request still goes on the run's own key and is booked the same way. A reply that opens a call block it never finishes is asked again, up to three requests, and their usage is summed. The translated route now also reports a text-tools reply's reasoning tokens.
