---
packages: @parcha/agentrun-serve, @parcha/agentrun-workflow-ui
kind: fix
---
When a workflow's `llm` call gets no text back from the model, its answer now includes a `warning` saying so and naming how the model stopped: "The model wrote no text (it stopped: length)." The answer is still `""`, so the run goes on, and an empty write-up stays a valid answer. The run drawer shows the warning on that call's card. Whitespace alone counts as no text. `warning` appears in the `llm` tool's `output_schema`, which stays open. A workflow whose own `out` schema for an `llm` call sets `additionalProperties: false` will now refuse an empty answer, instead of taking it silently.
