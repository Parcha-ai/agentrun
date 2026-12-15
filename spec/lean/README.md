# AgentRun semantics in Lean

A contributor specification for selected validation and execution rules in `packages/dsl`. Lean checks proofs about this model under their stated assumptions. Shared test cases compare it with the TypeScript interpreter; the implementation is not formally verified by these proofs.

The model uses core Lean and its standard library only. No Mathlib.

## Run it

Install [elan](https://github.com/leanprover/elan). The toolchain version comes from `lean-toolchain`.

```sh
cd spec/lean
lake build              # builds the model and checks every proof and the axiom audit
lake exe conformance    # runs every case in conformance/ against the model
```

The TypeScript side of the same corpus runs with the package tests:

```sh
pnpm run build
node --test packages/dsl/test/lean-conformance.test.mjs
```

A clean `lake build` takes about 20 seconds.

## What is modeled

| Lean | TypeScript |
| --- | --- |
| `Value.lean`: JSON values, state, the shared `getPath` resolver, `hasConcreteValue` | `workflow.ts`, `predicates.ts` |
| `Syntax.lean`: every node kind, predicates, templates, child workflows | `WorkflowNode`, `Predicate` |
| `Semantics.lean`: `eval`, one case per node kind, the parallel merge, `stepWrap` | `runNodeOnState`, `runNodeBody`, `mergeStageDelta` |
| `Validate.lean`: the structural rules of `validateWorkflow` | `validateWorkflow` |
| `Desugar.lean` | `desugarWorkflow` |
| `Run.lean`: validate, check input, run, project output | `runWorkflow` |

Everything the interpreter delegates is a field of `Oracle`: `runNode`, `runJudge`, `runEffect`, code execution, `ask` predicates, JSON Schema checks, the host policy's `decodeSubmission` and `afterNode`, and which of several concurrent failures is reported. The execution theorems quantify over oracle functions subject to their stated assumptions.

### What each oracle boundary hides

A theorem sees only what the engine does with an oracle's answer. Behavior inside a boundary is invisible to every theorem here:

| Oracle | Folds together | Invisible to the theorems |
| --- | --- | --- |
| `gen`, `report` (`runNode`) | The adapter session, `normalizeStringNullsForSchema`, the transport schema, `decodeSubmission`, stage-schema validation, `mergeStageDelta`'s filter to declared properties, and the whole `verify` loop with its `runJudge` drives | Which properties the filter drops, whether a submission is schema-valid, how many review drives ran and what they saw, and the `$verify` record's contents. The model only knows the value lands at the node's key, plus `$verify` and `$host` |
| `judge`, `pick`, `sift`, `route` without `valuePath`, `ask` (`runJudge`) | `validateAnswers`, `answersToValue`, the sidecar, sift's keep threshold, a sift's split into several requests under the host's limits, the question-count guard for static question sets | Answer validation failures other than as an adapter error, how confidences become values, which items sift keeps and why, and how many requests a sift sends |
| `effect` (`runEffect`) | Attempts, retry classes, backoff, deadlines, polling (`until`, `fail_when`, `interval_s`), memo reads and writes, the result schema check, `EffectOutcomeUnknownError` and late settlement | Every timing and retry property, and whether a poll ends. A `call` is one atomic answer, so F8 cannot be expressed in the model |
| `code` | Compiling and running the JavaScript transform | Anything the code does besides returning a value. Validation's code probes are not modeled |
| `schemaOk` | TypeBox `Check` against resolved schemas | Every schema-content rule |
| `afterNode` | The host's patch | Its content. Theorems that need a frame assume it is absent |
| `choose` | Which concurrent failure is reported | Timing: all branches and items run to completion in the model, and sibling cancellation is not modeled |

An oracle is a function of the call site, and a call site is its execution path. Within one run every oracle is called at most once per execution path: loop iterations, map items, branches and child workflows each extend the path. So a function loses nothing against a stateful adapter for a single run.

The validator model covers reachability of `requires`, `itemsPath` and interpolation heads, the reserved `$` keys, parallel disjointness as `declaredWrites` computes it, loop bounds, terminal report placement, output-path producers, artifact files produced by earlier shell calls, and child workflows validated with their invocation's input keys. It is intended to check a subset of the TypeScript rules. The validator sweep tests that relationship on the collected corpus; it does not prove it for all workflows.

## What is not modeled

- **JSON Schema.** Schema compilation, `$ref` resolution, question schemas and typed path checks need a schema engine. Schema acceptance is the `schemaOk` oracle. A judge's `choicesFrom` is modeled up to its placeholder: it must be one, its head must be produced upstream, and at run time it must resolve to a non-empty object (`choicesOk`). What each question in that object must be, and the schema it binds, are question-schema rules and are not modeled.
- **JavaScript.** Code nodes return what the `code` oracle says, and validation's code probes are not modeled. Conformance cases script each code node's return value, and the TypeScript test checks that the real code returned exactly that.
- **Effects in detail.** A `call`, including retries, polling, memoization and its deadline, is one atomic oracle call. Recovery polling relies on the host admission contract described in F8.
- **Host adapters, recovery, checkpoints, cancellation, cost and events other than control flow.** Recovery's `resume` and `commit`, checkpoint failure modes, abort signals and `onEvent` details are outside this model. What a recovery driver does with effects across crashes is a separate model in the same project, below.
- **Prompt assembly and text rendering.** SOP slicing, instruction text, `describe` rendering and escalation summaries are not modeled. The pick option text is an oracle field.
- **Number and string details.** Numbers are rationals. `trim` uses ASCII whitespace. Property reads on strings, such as `length` or indexes, are not modeled. An adapter returning `undefined` is outside the model, because oracles return JSON values.
- **Which concurrent failure is reported.** When several map items or parallel branches fail, TypeScript reports the first to fail in time. The model leaves the choice to the oracle's `choose`, so theorems hold for any choice.
- **Schema catalogs.** In the model, schema ids share one namespace across parent and child workflows. Conformance cases keep them unique.

## The recovery driver's effects

`AgentRunRecovery/Frozen.lean` is a second, independent model in this lake project: a recovery driver running a
workflow's call steps over a journal (`RecoveryJournal` in `packages/dsl/src/recovery/store.ts`), with a crash or a
failed commit between any two actions. It proves, for every number of steps and crashes, that an effect is on the
journal before it goes out, that no admission and no write goes out twice, that a completed effect's admission went
out exactly once and is never sent again, that a write this process did not admit is never sent, and that the driver
never moves past an effect it did not complete; a witness shows a resume does meet a completed effect, so those hold
over the step that answers it. A call the host declared a read may have its admission taken back
(`RecoveryJournal.retract`), when it is cut or when a resume meets it mid-read: it proves that only a read's is, and
that a read goes out once per admission, with witnesses that both ways back are reached. With the host's cancel, it proves that a stop the host let go of is on the journal or the host heard
that it is not, that a run with a stop admits and settles nothing, and that a cancelled run never resumes; a witness
shows a refused stop commit is reached and heard. `AgentRunRecovery/Check.lean` audits its axioms and lists its
theorems (thirteen of the names it lists are the fields of the invariants `Inv` and `StopInv`, which Lean counts as
theorems). The TLA+ model
`spec/receipts/Receipts.tla` states the same machine, and TLC checks it at small bounds with mutants
([`spec/receipts/README.md`](../receipts/README.md)). `lake build` builds and checks both Lean models.

## Theorems

| Name | File | What it says |
| --- | --- | --- |
| `T1_requires_sound` | `Theorems/Requires.lean` | If validation accepts with the input's keys, no node the validator checked fails `required_nonempty` because the first key of a required path is absent. Assumes schema checks reject `undefined`. |
| `T1_as_stated_is_false` | `Findings.lean` | The stronger claim, that validation rules out `required_nonempty` entirely, is false. |
| `T2_frame` | `Theorems/Writes.lean` | A completed node changes only keys in `mayWrite`: its `as` or label, the `$answers` and `$verify` sidecars, `report_markdown`, `artifact`, and `$host` for generative nodes. Holds for any oracle without `afterNode`. `$host` is untouched outside generative nodes even with `afterNode`. |
| `T2_parallel_no_domain_conflict` | `Theorems/Parallel.lean` | If no two branches may write the same key, apart from `$host`, the merge raises no domain write conflict. Assumes the branches complete and `afterNode` is absent. |
| `T2_merge_order_independent` | `Theorems/Parallel.lean` | The domain merge's success and every merged key are invariant under any permutation of branch results. |
| `T3_loop_ignores_late_iterations` | `Theorems/Loop.lean` | A loop's result does not depend on its body at any iteration index at or above `maxIters`. |
| `T3_loop_exit_count` | `Theorems/Loop.lean` | When `until` holds, it held after iteration `n` with `1 ≤ n ≤ maxIters`. |
| `T3_loop_events` | `Theorems/Loop.lean` | Every event of a loop is its own exit event or lies under `iterations/j` with `j < maxIters`. |
| `T3_runWorkflow_total` | `Theorems/Loop.lean` | Every run ends `complete`, `escalated` or `failed`. The content is that `eval` is structurally recursive, which the kernel checks, with each loop's fuel being its `maxIters`. |
| `T4_eval_desugar` | `Theorems/Desugar.lean` | Running a desugared node is running the node, for every oracle. |
| `T4_validate_desugar`, `T4_runWorkflow_desugar` | `Theorems/Desugar.lean` | Validation and `runWorkflow` cannot tell a workflow from its desugaring. |
| `route_value_declared_string`, `route_value_missing_fallback`, `route_value_missing_fails` | `Theorems/RouteValue.lean` | A route by `valuePath` selects the branch its stored string names, even when a fallback exists; a missing value takes only the declared `otherwise`, and without one the route fails. |
| `route_value_selected_continuation` | `Theorems/RouteValue.lean` | After its `requires` check, a route by value records `{value, taken, fallback}` and runs only the selected branch. No oracle is asked; the branch body may do anything. |

Two limits apply to what these results establish:

- **Conformance pins agreement, not equivalence.** The conformance cases were recorded from the TypeScript implementation and then matched by the model. They pin agreement on those cases and cannot establish that the implementation is equivalent to the model.
- **Totality is not liveness.** `T3_runWorkflow_total` is termination of the model, whose oracles answer atomically. It says nothing about the liveness of a run against live adapters. In F8, a recovery adapter must reject fresh admission after the original deadline while still allowing reads of completed receipts.

The validator mirror is checked the other way as well: `lake exe validator-sweep` asserts that the Lean validator accepts every TypeScript-accepted workflow in its corpus. The corpus is every workflow the repository's own test suites pass to the public API, plus the conformance cases and the author skill examples (see [the sweep](#validator-sweep)).

`AgentRunSemantics/Check.lean` prints the axioms of every theorem and fails the build if any theorem depends on more than `propext`, `Classical.choice` and `Quot.sound`. Counterexamples are evaluated by the kernel with `decide +kernel`, never `native_decide`.

## The record gate

`AgentRunEnvelope/Gate.lean` is a second, separate model: how a node delivers its typed record through one `submit` tool in `packages/serve/src/workflow/record.ts`. Its `gate` and `step` are the core's `gate` and `spend`. It proves that a reviewer with no verdict never sends a record back, that the second reading sends a record back at most once, that every answer short of a delivery spends exactly one attempt, and that a run has ended after as many answers as it has attempts. `packages/serve/test/record-core.test.mjs` asserts the same rules of the TypeScript functions.

The model is of those two functions, not of the `submit` tool built on them. The tool leaves `step` at one point: the nudge that spends the last attempt still continues the run, and the one submission after it is decided, so the stored count can read one past the budget and a run can take one answer more than `session_terminates` states. `packages/serve/test/record-tool.test.mjs` pins that behaviour by name.

`AgentRunEnvelope/Check.lean` audits its axioms and lists every theorem the model declares under `#guard_msgs`, so adding, renaming or removing one fails `lake build` until the list is edited.

<a id="findings"></a>
## Findings

The table records counterexamples and their disposition. Findings F6 and F8 have the evidence noted in their rows rather than a shared conformance case. `packages/dsl/test/lean-conformance.test.mjs` runs each case on the TypeScript interpreter. `packages/dsl/test/lean-findings.test.mjs` keeps what no case pins: F4's error text, F5's typed output, F7's append order in both branch orders, and F8. Static validation cannot predict arbitrary code patches or future model output. [Issue #10](https://github.com/Parcha-ai/agentrun/issues/10) records follow-up opportunities for earlier diagnostics.

Disposition: **fixed** has a regression test, **runtime** needs values produced during execution, **host** is an adapter obligation, and **document** is intentional behavior. The model is separate from the runtime; each runtime fix needs its own TypeScript change and regression test.

| Id | Disposition | Finding | Case |
| --- | --- | --- | --- |
| F1 | runtime | Static reachability stops after dynamic control flow and tracks producers, not future values. At execution, `requires` rejects missing or empty values before constructing the consuming agent. More static reachability checks could improve diagnostics; they cannot guarantee non-empty model output. | `requires-after-code`, `requires-empty-submission` |
| F2 | runtime | Arbitrary code patches need the runtime `parallel_write_conflict` guard. Static `declaredWrites` also omits predictable unaliased labels and `$answers`/`$verify` sidecars; checking those earlier remains a diagnostic improvement. Conflicting branches cannot silently overwrite each other. | `parallel-code-collision`, `parallel-label-collision` |
| F3 | document | An unaliased code node may write `$`-prefixed keys other than `$host`. `as` keys and labels used as state keys by unaliased `agent`, `decide`, `extract`, and `code` nodes reject that prefix. Patches reserve `$host` specifically. The host-integration guide states this boundary. | `code-writes-dollar-key` |
| F4 | fixed | Validation rejects a child invocation whose top-level `input` names `$host`, before any parent or child node executes. Nested data and other `$`-prefixed input keys remain allowed. | `child-input-host` |
| F5 | runtime | A permissive child output schema can allow `undefined`; `requires` then rejects it. An explicit parent output type rejects it at the child boundary instead. Authors must declare the output they need. T1 needs its schema hypothesis. | `child-undefined-output` |
| F6 | document | "A node writes only its `as` or label, plus `$host`" understates the write set: judges and picks write `<as>$answers`, verified nodes write `<as>$verify`, unaliased code nodes write whatever they return, and `afterNode` may write any key but `$host`. `mayWrite` in `T2_frame` is the accurate set. | none; see `F6_writes_beyond_as_or_label` |
| F7 | fixed | A scalar write and an array write on the same new `$host` key are a `parallel_write_conflict` in either branch order (`T2_host_mixed_shape_conflicts_either_order`); before, one order silently replaced the scalar. Appends still join in branch order by design (`T2_host_merge_order_dependent`). | `parallel-host-scalar-then-array`, `parallel-host-array-then-scalar`, `parallel-host-append` |
| F8 | host | With `deps.recovery`, the host must reject fresh admission and further polling after the original deadline. Reading a completed durable receipt after expiry is allowed. The integration test covers absent, incomplete and completed receipts; an adapter that ignores this contract can poll indefinitely. | TypeScript test only; calls are atomic in the model |
| F9 | fixed | One resolver serves predicates, `requires`, interpolation, `itemsPath` and `output.path` (`F9_fixed_one_resolver`): a record by key, an array by a canonical in-bounds index, anything else to `undefined`. A gate on `scores.0` fires when `{scores.0}` resolves (`F9_fixed_predicate_indexes_arrays`). | `predicate-array-index` |

<a id="validator-sweep"></a>
## Validator sweep

For theorems that assume Lean validation succeeds, applying the result to a TypeScript-accepted workflow also requires agreement between the validators. `Validate.lean` describes the intended correspondence; the sweep checks the acceptance direction on collected examples:

```sh
pnpm run build
node spec/lean/sweep/collect.mjs spec/lean/.lake/validator-corpus.json
cd spec/lean && lake exe validator-sweep .lake/validator-corpus.json
```

`collect.mjs` runs the DSL, Pi and example test suites (at node's default concurrency unless `--test-concurrency <n>` or `TEST_CONCURRENCY=<n>` says otherwise) with an import hook (`sweep/capture-*.mjs`). The hook records every workflow passed to `validateWorkflow`, `runWorkflow`, `runWorkflowSlice`, `runTypedWorkflow` and `dryRunWorkflow`, with the input keys of that call. The collector adds the author skill's examples (with their sample inputs' keys) and the conformance workflows, then records the TypeScript validator's verdict for each. `validator-sweep` fails if the Lean validator rejects a workflow that TypeScript accepts in that corpus. In CI the hook runs in the test shards that already run those suites (the `lean-<n>` shards, whose pool `scripts/ci-shards.json` names, on Node 22.23.2), each shard keeps its captures as an artifact, and the `lean` job builds the corpus from them with `collect.mjs --captures <dir>` (one per shard; it fails when a directory is missing or empty, or when one of the three suites contributed nothing) instead of running the suites again. Incompatible validator changes exercised by the corpus still fail the `lean` job. The direction is one-way on purpose: the Lean validator is intended to check fewer rules, so it may accept workflows TypeScript rejects.

## Add a conformance case

1. Write `conformance/<name>.json` with `workflow`, `input`, and a `script` of adapter answers keyed by execution path (`gen`, `judge`, `effect`, `after`). A sift's `judge` entry is `{"items": [{"answers": {...}, "keep": true}, ...]}`, one entry per item with the keep verdict the model's oracle returns, so one script serves however many requests the interpreter splits the sift into. An optional `limits.maxQuestionsPerRequest` sets the host limit for the case (default 256).
2. Record the TypeScript result with `pnpm run build`, then `node spec/lean/conformance/record.mjs spec/lean/conformance/<name>.json`. The recorder also fills each code node's return value. Review the diff: a recorded change is a behavior change.
3. Run `lake exe conformance`. The model must agree before the case lands.

## Add a theorem

Put it in `AgentRunSemantics/Theorems/`, import the file from `AgentRunSemantics.lean`, and add a `#print axioms` entry under `#guard_msgs` in `AgentRunSemantics/Check.lean`. When a claim is false, retain its counterexample in `Findings.lean` and record its disposition in the findings table. Test documented behavior with a passing assertion. Use an executable `todo` reproducer for a pending fix, and remove the marker when the fix lands. State any narrower theorem and its assumptions explicitly.
