---
packages: @parcha/agentrun-harness-acp, @parcha/agentrun-serve
kind: fix
---
agy now remembers a reply the person interrupted (Esc). agy drops a cut-off reply from its own conversation, so its next request carried the person's next words right after the words before, as if the model had never answered. Asked to "go on", the model said the interrupted reply wasn't in its history and asked the person to paste what was on their screen. The Gemini proxy (for the pane's agy and for ACP agy runs) now keeps the text a turn's answer streamed when agy cut it off, and puts it back as the model's turn in each later request of that conversation. Only text is kept: no thoughts, and no function call agy never ran (Gemini refuses a call without its response). The reply goes back in the policy's `apply`, so the request is held and priced with it under the run's cap. Later requests of that conversation carry the cut-off reply's text as input tokens, as they would had agy kept it.
