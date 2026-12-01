---
packages: @parcha/agentrun-dsl
kind: feature
---
`dryRunWorkflow` takes `effects`, a function handed each `tool` or `executor` call's request (as `runEffect` is) that returns or resolves to the result to use, or `undefined` to have one synthesized as before. Returned results are held to the call's `out` schema. A dry run that fails while running deterministic code now says what it ran on that was made up, for example "(on made-up values: the input and 1 call result came from their schemas, so a lookup that joins them can miss; give the dry run input and effects to run it on real ones)", and says nothing extra when the host supplied both.
