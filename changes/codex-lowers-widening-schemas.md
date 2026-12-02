---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex, @parcha/agentrun-kernel
kind: fix
---
A tool whose input schema holds a shape Codex 0.164.0 drops without narrowing what the model may send (`propertyNames`, `contains`, `dependentRequired`, `not`, `if`/`then`/`else`, `patternProperties` with `additionalProperties` absent or true) is no longer refused on codex at the save, the plan or the apply. A monid endpoint such as exa's `/answer`, whose body's `outputSchema` holds `propertyNames`, now saves and deploys on codex. The adapter offers Codex a lowered copy without the shape, says it in the tool's description, and the host checks every call against the whole schema before it is sent.
- An enum or const with no `type` whose values are all integers, all numbers or all booleans is offered with that `type`. One that mixes types, or a null alone, is still refused.
- Still refused on codex: a tuple `items`, `prefixItems`, a boolean `items`, an enum or const holding an object or array, `patternProperties` beside `additionalProperties` false or a schema, and `allOf` with constraints in its members.
- A call of a monid endpoint or a run's MCP tool whose arguments do not match the tool's input schema is answered as an error naming each mismatch, and is not sent: no monid run, nothing charged, nothing reaches the MCP server. A schema the check cannot compile (a tuple `items`) is left to the server. The kernel exports this check as `toolArgumentsCheck`.
- A package's plan (`dry_run`) now refuses what its apply's save refuses, in the same words: a grant the agent's harness refuses, a monid pin, the agent's place.
- A request's `x-request-id` is kept when it is 1 to 64 letters, digits, `_` or `-`; otherwise the server makes one as before. It is echoed in the `x-request-id` header and an error's `request_id`, warming answers included.
- `scripts/monid-schema-audit.mjs` (with `MONID_API_KEY`) lists each monid endpoint and what each harness's save says of its input, Codex before and after lowering.
