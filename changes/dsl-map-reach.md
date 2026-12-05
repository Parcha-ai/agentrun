---
packages: @parcha/agentrun-dsl
kind: feature
---
`validateWorkflow`'s reachability checks go on inside and past a map or a loop, where they used to stop, and what they find there is a warning, never a refusal: a save, a run's start and a check with `inputKeys` take the workflow as before. A map's body is checked with `item` and `item_index`, and its `resultPath` must be a key the body writes on every path; past the map the state holds the keys before it, its `as` (a list of the body's result, typed when that result is) and its `failedAs`, never the body's own writes. A loop's body is checked with its own writes present, since a later pass reads them, and past the loop the state is what the body leaves. A code node in a map body stops the check inside that body only; a loop holding an unaliased code node stops it, as before. What the checks find before any map or loop keeps its severity.
