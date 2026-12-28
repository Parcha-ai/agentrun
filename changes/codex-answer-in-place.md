---
packages: @parcha/agentrun
kind: feature
---
`agentrun codex` stays open when the run asks a question or finishes. The terminal shows the question and hands your next message to the run as its answer; after the end, your next message goes on with the run. A message whose reply is lost is sent again under the same key, so the run has it once. When you leave Codex with a message still on its way, the command waits a few seconds at most and says so if the run may not have it. While the run waits for an approval, the terminal says what for.
