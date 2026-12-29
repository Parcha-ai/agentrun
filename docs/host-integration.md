# Integrate with your application

AgentRun executes a workflow through adapters supplied by your application. Start with the [support integration example](support-quickstart.md), which connects one search tool, Jev decisions and an existing agent.

| Interface | Application responsibility |
| --- | --- |
| `runEffect` | Dispatch permitted tools and validate their receipts. Own file access, external actions and idempotency storage. |
| `runNode` | Run an agent with the supplied instructions, projected input, output schema, tools and cancellation signal. Forward review feedback when the node permits draft repair. |
| `runJudge` | Answer the declared typed questions. The optional [Jev adapter](../packages/jev/README.md) implements this interface. |
| Lifecycle hooks | Store checkpoints and receipts, reconcile interrupted effects, and retain the runtime and adapter versions needed for recovery. |

Your application controls credentials, tools, budgets and delivery. An accepted model answer or completed workflow does not prove that an external action succeeded.

## Browser dependency pins

Applications using `@parcha/pi-browser` need Zod 4.6.6 or later for every installed copy, including Stagehand's dependency. Set the dependency and override in the application's root `package.json`:

```json
{
  "dependencies": { "zod": "4.6.6" },
  "overrides": { "zod": "$zod" }
}
```

Merge these entries with the application's other dependencies and overrides, then reinstall with npm 11. `npm ls zod --all` must show only patched versions. npm applies overrides from the application root; a library's own override does not control its consumers. The workspace's own install uses the same override. The package check's consumer does not: it audits what an application gets without one.

## Admit a workflow before running it

Use `inspectWorkflow` to read structure and required capabilities without running authored code. `validateWorkflow` can execute JavaScript probes. Code nodes run with process privileges, so untrusted authors require isolation supplied by your application: pass `deps.runCode`, and the interpreter hands each code node to it instead of compiling it. `transformScript(source)` gives a node's function as one script for an engine of your own: a function of one string, the JSON of `{ state, ctx }`, that answers the JSON of a `TransformOutcome`, with the same shadowed globals and the same checks as the in-process executor. It uses only the language, so it runs in an isolated engine with no host objects (`@parcha/agentrun-serve` runs it in QuickJS compiled to WebAssembly).

Keep approval separate from the candidate document. A workflow cannot grant itself permission to use a tool or change its own acceptance checks. When nodes name SOP sections, supply the complete source text through `deps.sop`. Each decision must receive every section it depends on.

Root input schemas are checked before dispatch. Completed outputs must satisfy the declared output schema. Handle `escalated` results and thrown errors as separate outcomes; an escalation retains its reason and partial state.

## Cancellation and effects

Adapters receive a cancellation signal. Honor it in tool and model calls and bound their execution. An admitted effect may finish after cancellation; stopping the workflow does not undo it.

`EffectOutcomeUnknownError` retains a settlement promise for an effect still pending at cutoff. An `AggregateError` can contain several uncertain effects. Preserve those errors and reconcile their receipts before retrying. See the [effect and cancellation contracts](guide.md#contracts-and-limits).

`effectOf(node)` tells the engine which `via: "tool"` calls only read. A read is a call that, run again with the same input, changes nothing outside the run. Answer `"read"` only for tools whose code you control and know to be reads. When a stop or the call's deadline cuts a read before it settles, the engine abandons it instead of raising `EffectOutcomeUnknownError`. A sibling's failure then reports no uncertain effect for it, and a deadline counts as a `timeout` that `retry.on` can take. `runEffect` receives `readOnly: true` for these calls. A read adapter must still stop when its signal is aborted. Leaving `effectOf` out, throwing from it, or answering anything other than `"read"` makes the call a write, which is the default. The engine treats `shell` and `executor` calls as writes no matter what `effectOf` answers. A workflow document cannot declare a call read. Under recovery, a read that throws or is cut is retracted from the journal with an `effect_retracted` note instead of staying unknown, and a resume after a process died mid-read runs it again rather than refusing it with `FROZEN_EFFECT_UNKNOWN`. This needs a journal with `retract` (the memory and file stores have it); a completed effect is never retracted, and a write still waits for you to reconcile it.

`onEvent` is best effort and cannot gate persistence. JSON event data is a detached snapshot: observer mutations cannot change execution state or recovery records. Accessors are never evaluated while copying; unsafe non-JSON values remain invalid for required host trace validation rather than becoming valid data or disappearing. Use required checkpoint hooks when a failed write must stop execution. The DSL provides hooks, not a durable scheduler or exactly-once delivery.

## Recovery and versions

Store the workflow digest together with interpreter, adapter and policy versions. The digest identifies the document, not the software or permissions used to run it. Preserve those versions and receipts for an active persisted run.

`executionPath` identifies nested child, branch, map-item and loop-iteration locations. A recovery host for newly composed structures must set `recovery.supportsExecutionPaths: true` and key stores by the full path. This declares host support; it does not implement storage. Reject structures your recovery implementation cannot resume.

Existing flat graphs retain their older effect keys. Repeated calls with the same label, transport and resolved input can reuse a memoized result, including across loop iterations. Use `call.poll` for repeated status checks and include an operation identifier for distinct effects. New composed graphs use path-scoped keys; this does not migrate old stores.

## Decision receipts

Each judge request is one decision, even when it contains several questions. A `judge`, `pick`, `sift`, semantic `route`, `ask` predicate or `verify` review can make a request. A `route` by `valuePath` makes none. Supply `recordDecision(receipt, exchange)` to keep the decisions.

- It is awaited before the answers reach state, an event or a branch. If it rejects, the node fails with `WorkflowDecisionRecordError` and nothing acted on the answers.
- A `DecisionReceipt` holds the questions, the answers as they came back, the `rule` that turns them into an `action` (every threshold included) and the action. `rederiveDecision(receipt)` recomputes the action from the receipt alone, so a stored decision can be explained, or evaluated under another threshold, without a model call.
- `receipt.id` is the request's identity: its execution path, kind and position among its node's requests, with the questions and a hash of the state it asked about. Provider and model pins and image references also enter the id. The same request asked again has the same id. The decision events (`judge.answered`, `route.chosen`, `ask.evaluated`, `verify.answered`) carry it as `decision_id`; a sift's `judge.answered` carries `decision_ids`, one per request. `runJudge` receives it as `decisionId`.
- `status` is `answered`, `failed` (the judge rejected, or its answers were refused; what came back is kept) or `cancelled` (the request's signal was aborted before it settled, so whether it was served is not known). A request is recorded in every case, before its failure is thrown.
- A sift over `maxQuestionsPerRequest` or `maxStateBytesPerRequest` sends several requests and records one receipt for each. `request.items` lists the positions in the sifted list a request covers, and its action names kept items by their position in that request. When one request fails, the requests still in flight are cancelled and recorded as `cancelled`, a request that had already answered keeps its `answered` receipt, and no event names any of them: the sift decided nothing.
- `exchange.request` is the request as `runJudge` received it, and when `runJudge` returns, `exchange.result` is its result. If it throws, `exchange.result` can be absent or contain only an empty answer set and available cost or state information.

To make decisions durable across a restart, also supply `recovery.decision(id)`. When it returns an `answered` receipt, its answers are used and the judge is not asked again: a resumed run decides what the interrupted run decided, including a loop's `until: ask` and a route whose branch had already started. Such a decision is not recorded again and its event carries `replayed: true`. A split sift marks its event as replayed only when every request was replayed. Any other receipt, or none, means the request is asked. A receipt is evidence of what was decided, not of what was committed: the node's commit is still `recovery.commit`.

## Host policy around generative nodes

A host often has policy that is not part of the workflow language: a duty paragraph for the node that emits the terminal record, runtime metadata the model reports beside its record, an artifact field only the host can fill. `deps.hostPolicy` carries that policy as application code. Nothing in a workflow document can name or reach it, so a candidate workflow cannot change its host's channels.

| Hook | When | What the engine guarantees |
| --- | --- | --- |
| `systemBlocks(context)` | before a generative node runs | appended after the node's instructions; `context.terminal` is true for the node whose `out` is the workflow's output schema |
| `submissionSchema(stageSchema, context)` | before a generative node runs | the adapter submits against the returned schema; the raw submission is validated against it |
| `decodeSubmission(submission, context)` | after an accepted submission | returns `{ value, host? }`; `value` is validated against the unchanged stage schema and is what a `verify` clause reviews; `host` is merged into the reserved `$host` state key, so it is checkpointed and restored with the state, isolated per map item, branch and child like the state, excluded from a path-less output projection and returned as `result.host` |
| `afterNode(context)` | after any step, before commit and checkpoint | the returned patch is domain state: downstream nodes, recovery and output validation see it |

`context` names the workflow, the node (`kind`, `label`, `out`, `as`), the `executionPath`, the map `item` when inside a body, and for `decodeSubmission` the current `$host` so the host can accumulate (a list of concerns, for example). Validation rejects `$`-prefixed `as` keys and labels used as state keys by unaliased `agent`, `decide`, `extract`, and `code` nodes. Code patches may contain other `$`-prefixed keys, but a code node or `afterNode` patch that writes `$host` fails with `reserved_state_key`. Parallel branches merge their `$host` deltas key by key: arrays append what each branch added in declared branch order, an unchanged value is kept, and conflicting writes (including a scalar and an array at the same key) fail with `parallel_write_conflict`. A map item's host state stays in the item's result state; a child workflow applies the same policy with its own context and its own `$host`, and only the child's validated output crosses back to the parent.

Keep the returned transport schema a superset of the stage schema. A decoder that drops a required domain field fails on the stage schema with `WorkflowOutputInvalidError`, and a review candidate that fails the transport schema is returned to the adapter as a rejection message so the same session can repair it.

## Host metadata on nodes

Every node accepts an optional `metadata` object. It belongs to the host: a place for the host's own markers on a node, such as the preset that generated it, that the host writes and reads back from the document. The engine treats it as opaque.

- Validation checks only that `metadata`, when present, is a plain object. A string, array, number, boolean or `null` is refused with an error naming the node. Keys and values are any JSON and are never inspected.
- The engine never reads it. Desugaring, `dryRunWorkflow`, `runWorkflow` and the author's candidate loop carry it through verbatim. It never enters state, events, prompts, judge requests or effect idempotency keys, so a run with metadata produces the same state and events as the same run without it.
- `workflowSha256` hashes the whole document, so metadata is part of the digest. Changing a marker changes the digest.
- Hooks that receive the node itself, such as `runEffect` and the recovery store, see it with its metadata.

The author contract tells authors to set only the metadata keys the host addendum names. A host that wants authors to write a key declares it in `metadataKeys`; without that field, authors set none. Enforce the keys in your acceptance callback, as with `rules`.

## Host addendum for authoring

Authoring has the same split as execution. The package owns the language: `authorContract()` renders it, `validateWorkflow` enforces it, and both read one vocabulary of node kinds, fields and predicates. A host supplies only what is its own through an `AuthorHostAddendum`. The package renders the addendum once, after the language, and never contains host vocabulary itself.

| Field | What the host declares | What the package does with it |
| --- | --- | --- |
| `name` | the host's name | the addendum's heading |
| `initialState` | the keys the host seeds into state, each with what it holds | tells the author the seed; `authorWorkflow` validates candidates against exactly these keys |
| `outputTypes` | its artifact types, each `prose` (the report writer under the host's name) or `file` (a produced file) | lists them; `authorWorkflow` refuses any other artifact type; `applyHostOutputTypes` turns prose types into the report writer for validation, acceptance and execution |
| `nodeKinds` | the node kinds it runs | lists them; `authorWorkflow` refuses any other kind |
| `rules` | host rules, one sentence each | renders them verbatim; the host enforces them in its acceptance callback or tool admission |
| `metadataKeys` | the node `metadata` keys an author may set, each with what it holds | lists them; without it the contract tells authors to set no metadata; the host enforces the keys in its acceptance callback |

`authorWorkflow` returns the candidate as authored. A host with prose output types validates and runs `applyHostOutputTypes(workflow, host)` and keeps the authored bytes for its digest. A host that accepts other spellings of its type names passes `{ normalizeType }`, a function from an authored type to one of `host.outputTypes` (or null): `applyHostOutputTypes(workflow, host, { normalizeType })`. Without it a type is matched exactly.

An addendum cannot change a language rule: it is appended after the language, which states that host rules add to it. Keep procedural knowledge a domain teaches in the host's expert data rather than in `rules`; the addendum is for what the host is, not what a domain learned. A host registers the rendered contract (`renderAuthorContract({ host })`), not the neutral skill, so a session reads the host rules without calling any tool. The package's own skill and its generated `language.md` stay host-neutral.

## Adopt the document with another interpreter

`defineWorkflow` emits Workflow v2 JSON. Another interpreter can consume that document without importing this runtime, but a shared format number does not establish equivalent behavior.

Validate against the interpreter that will execute the document. Test its supported nodes, input and output contracts, assembled SOP instructions, cancellation and recovery. Keep the current interpreter available until those checks pass. Activate changed definitions as new candidates and retain old receipts if rollback or reconciliation is needed.

### Host preparation of observations

A host with required trace validation can supply synchronous `prepareEvent(event)`.
It receives the event before generic copying, must not mutate it, and must return a
detached snapshot for `onEvent`, or `undefined` to omit a rejected event. Preparation
and observer exceptions cannot replace execution failures or interrupt recovery cleanup.
For required trace validation, the host aborts its supplied signal before omitting the
event. Cancellation stops subsequent work while preserving uncertain-effect handles and
partial-result persistence. This is a trusted host boundary, not a user callback or a
sandbox. Without it the interpreter detaches JSON values and preserves unsafe non-JSON
shapes for host validation.

The generic DSL adds no payload or resource limit. Scoped location and child-label forwarding preserve the observation boundary,
so one event is prepared once regardless of graph nesting.
