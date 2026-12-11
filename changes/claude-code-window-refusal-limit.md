---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-claude
kind: fix
---
A claude-agent run whose input Claude Code refuses as over the window it allows the model ("Prompt is too long") now ends at a limit (`run_failed`, `details.reason` `"limit"`), as pi's own window refusal already does. Before, it failed as a broken harness (`harness_error`). The CLI refuses before it sends any request, so nothing is booked. A harness states the words its CLI uses for such a refusal in its facts (`AdapterFacts.refusedForItsWindow`, optional), and serve reads them for a failed CLI turn without naming any harness. No API field or value is new. As with pi's limit end, the details name no model.
