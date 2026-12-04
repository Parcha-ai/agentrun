---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-acp, @parcha/agentrun-harness-claude, @parcha/agentrun-client, repo
kind: fix
---
Every harness AgentRun caps now ends a run whose final answer its spend cap cut the same way: `failed`, `run_failed`, in the cap's words (which name the cap that lets it finish), with `details.reason: "cap_cut"` (openapi `outputlimit/2`). A host can tell a cap's cut from any other failure without reading words. The reason comes from the answer's stop, never from its words.
- **The run's status changes on `/v2`, and API callers see it.** A pi, Goose or agy run cut by its cap used to read `completed` with `result.cut` `output_limit`, as if the model's own output limit had cut it. It now reads `failed` `run_failed`, `details.reason` `cap_cut`, with no `result.cut`. Claude Agents and Codex runs cut by their cap already ended this way, and they now carry `details.reason` `cap_cut` too.
- Cursor runs are billed to the owner's Cursor plan with no AgentRun spend cap, so none is cut by one.
- A capped run whose request the cap left at the output it asked, cut there, is the model's own limit and ends `completed` with `result.cut`, as before.
- `@parcha/agentrun-kernel/process` exports `keptCapCuts` and `capCutOf`, which the Claude Agents and ACP adapters share.
