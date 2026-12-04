---
packages: @parcha/agentrun-client
kind: breaking
---
`runs.pause` and `runs.resume` in the TypeScript client take an `Idempotency-Key` in a new second argument, `params`, as `runs.message` does. Their request options move to the third argument: `runs.pause(id, { signal })` is now `runs.pause(id, undefined, { signal })`. A call with only the run id is unchanged.
