<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Parcha-ai/agentrun/main/docs/assets/readme/dsl-machine-dark.svg" />
  <img width="100%" alt="AgentRun Workflow DSL. A call feeds a map, three judges answer in parallel, code filters the results and pick selects one." src="https://raw.githubusercontent.com/Parcha-ai/agentrun/main/docs/assets/readme/dsl-machine-light.svg" />
</picture>

**A model writes the plan once. AgentRun runs it step by step. Jev makes the judgment calls.**

An agent loop can spend tokens deciding the next step on every ticket. The DSL saves the steps as typed JSON **nodes**. Jev can answer “Is this urgent?” while code applies your routing rules.

AgentRun checks schemas and data paths **before the first tool call**. Dry-run the plan for free with synthetic answers. Save run events as a durable trace to inspect each decision, then rerun the workflow on fresh input.

[Docs](https://agentrun.ai/docs) · [Playground](https://console.agentrun.ai/#/playground) · [17 nodes](#all-17-node-kinds) · [Durable runs](#durable-runs) · [API](#public-api)

## Try it in 60 seconds

**Node.js 24.24.0+** · No API key. Once npm fetches the package, the demo runs offline with scripted judgments.

```sh
npx @parcha/agentrun-dsl@latest demo
```

A ticket asks for a refund on a duplicate charge. The trace ends with a confidence check and a routing decision.

```text
  check-confidence · escalate.evaluated
  choose-queue · node.start
  choose-queue · code.patch
  choose-queue · node.end

Status: complete
{
  "queue": "billing",
  "priority": "normal"
}
```

### Run it with no key

What if the ticket could go either way? Run the same workflow on both inputs. Install the [npm package](https://www.npmjs.com/package/@parcha/agentrun-dsl) from the `latest` tag (currently a beta). TypeScript consumers need TypeScript 5.4+.

```sh
npm install @parcha/agentrun-dsl@latest
```

Save this as `demo.mjs`.

```js
import { runTriageDemo } from '@parcha/agentrun-dsl/demo'

for (const scenario of ['billing', 'ambiguous']) {
  const { result } = await runTriageDemo(scenario)
  const outcome = result.status === 'complete'
    ? result.output.queue
    : result.escalation.kind
  console.log(scenario, result.status, outcome)
}
```

```sh
node demo.mjs
```

```text
billing complete billing
ambiguous escalated human_review
```

Below 0.7 confidence in the category, `check-confidence` stops the run for a person. The second ticket never reaches `choose-queue`.

## Five nodes, one bug report

> “Crop is broken.”<br>
> “Could you add more fonts?”<br>
> “Undo crop crashes the editor on a second click.”

Two bugs, one feature request. Which bug can you reproduce? Follow the [workflow in the illustration](https://github.com/Parcha-ai/agentrun/blob/main/packages/dsl/docs/feedback.json). Its `chain` runs `call` → `map` → `code` → `pick`. The `judge` runs **inside** the map.

### 1. `call` reads the reports

Your application runs `feedback_list`. AgentRun checks the result against the `Page` schema. The field `as` gives that result a name in the run’s state, so the next node can read `page.reports`.

```json
{
  "node": "call", "label": "read-reports",
  "via": "tool", "tool": "feedback_list",
  "args": {}, "deadline_s": 10,
  "out": "Page", "as": "page"
}
```

### 2. `map` gives each report its own judge

Up to three reports can be in flight at once. Each copy of the body sees its own `item`. The map collects each `verdict` into `checks` in input order, even if the answers arrive out of order.

```json
{ "node": "map", "label": "check-each",
  "itemsPath": "page.reports", "as": "checks",
  "resultPath": "verdict", "maxConcurrency": 3,
  "body": { "node": "judge", "label": "is-bug",
    "state": { "report": "{item}" },
    "out": "Question", "as": "verdict" } }
```

### 3. `judge` asks one typed question

Here’s that body up close. The `Question` schema declares a boolean called `bug`. Its description asks “Does the report describe a bug?” With the [Jev adapter](https://github.com/Parcha-ai/agentrun/blob/main/packages/jev/README.md), Jev returns a probability. AgentRun turns a value of 0.5 or higher into `true`.

```json
{
  "node": "judge", "label": "is-bug",
  "state": { "report": "{item}" },
  "out": "Question", "as": "verdict"
}
```

### 4. `code` keeps the two bugs

The scripted answers give us `true`, `false`, `true`. The position of each answer tells us which report to keep. A JavaScript filter drops the font request.

```json
{
  "node": "code", "label": "keep-bugs",
  "as": "bugs",
  "code": "s => s.page.reports.filter((_, i) => s.checks[i].bug)"
}
```

### 5. `pick` chooses an existing report

The judge chooses between the two remaining items. AgentRun looks up the selected item in `bugs`. The workflow’s `output.path` is `best.item`, so you get the **original words**.

```json
{
  "node": "pick", "label": "clearest",
  "itemsPath": "bugs", "as": "best",
  "describe": "{item}",
  "instructions": "Which report is easiest to reproduce?"
}
```

> **Undo crop crashes the editor on a second click.**

<details>
<summary><strong>Run these five nodes offline with a local tool and scripted decisions</strong></summary>

Save [the workflow JSON](https://github.com/Parcha-ai/agentrun/blob/main/packages/dsl/docs/feedback.json) as `feedback.json` beside `demo.mjs`. Review the JavaScript in the `code` node before running it. Save this as `feedback.mjs`.

```js
import { runWorkflow } from '@parcha/agentrun-dsl'
import workflow from './feedback.json' with { type: 'json' }

const reports = [
  'Crop is broken.',
  'Could you add more fonts?',
  'Undo crop crashes the editor on a second click.'
]

const result = await runWorkflow(workflow, {}, {
  async runEffect() { return { reports } },
  async runJudge({ kind, state }) {
    if (kind === 'pick') {
      return { answers: { pick: {
        type: 'choice', choice: 'item_1',
        probabilities: { item_0: 0.1, item_1: 0.9 }, confidence: 0.9
      } } }
    }
    const probability = [0.93, 0.05, 0.99][reports.indexOf(state.report)]
    return { answers: { bug: { type: 'noul', noul: probability } } }
  }
})

console.log(result.state.checks.map(check => check.bug))
console.log(result.output)
```

```sh
node feedback.mjs
```

```text
[ true, false, true ]
Undo crop crashes the editor on a second click.
```

The example assumes at least one report survives. For a batch that might have no bugs, put an `escalate` node with an `empty` predicate on `bugs` before `pick`.

</details>

## All 17 node kinds

These names come from [`WORKFLOW_NODE_KINDS`](https://github.com/Parcha-ai/agentrun/blob/main/packages/dsl/src/vocabulary.ts) in `@parcha/agentrun-dsl/vocabulary`. See the [language reference](https://github.com/Parcha-ai/agentrun/blob/main/packages/dsl/skills/author/references/language.md) for each field and [Jev decisions](https://github.com/Parcha-ai/agentrun/blob/main/packages/dsl/skills/author/references/jev-decisions.md) for question design.

| Node | What it does |
| --- | --- |
| `chain` | Run steps in order. |
| `code` | Transform state with a synchronous JavaScript function. |
| `agent` | Gather evidence with the tools your host allows. |
| `decide` | Ask an agent to decide from the evidence in state. |
| `extract` | Copy facts from the input into a typed record. |
| `report` | Write the final report as Markdown. |
| `artifact` | Produce a file or prose deliverable. |
| `map` | Run a body per item and collect results in order. |
| `parallel` | Run branches from the same state and merge distinct keys. |
| `loop` | Repeat a body until a predicate holds or the iteration limit is reached. |
| `escalate` | Stop for review when a condition holds. |
| `call` | Ask the host to run a tool, executor or shell command. |
| `workflow` | Run a child workflow with its own input, state and schemas. |
| `judge` | Turn typed questions into booleans, choices or scores. |
| `pick` | Select one item from a list, optionally allowing no selection. |
| `sift` | Judge items in batches and keep those that pass. |
| `route` | Choose a branch by a stored value or a judgment. |

## Draft, check, dry-run, run

1. **Draft.** `authorWorkflow` gives your model the [author contract](https://github.com/Parcha-ai/agentrun/blob/main/docs/authoring.md#one-author-contract) and keeps the proposed workflow and feedback. It leaves execution to you.
2. **Check.** `inspectWorkflow` shows the tree and required adapters without executing code. `validateWorkflow` checks structure, schemas, paths and predicates. Each issue has a JSON Pointer `path` and a rule `code` so the author can fix the offending node.
3. **Dry-run.** `dryRunWorkflow` uses synthetic answers without contacting a model or tool. Look for `passed`. A `failed` result lists `problems`. With `not_run`, read `skipped` to see what went untested.
4. **Run.** `runWorkflow(workflow, input, deps)` uses [your adapters](https://github.com/Parcha-ai/agentrun/blob/main/docs/host-integration.md) and returns a schema-checked output or an escalation. Execution and verification errors throw.
5. **Follow the run.** Have your host persist events from `deps.onEvent` to keep a trace. In `@parcha/agentrun-dsl/graph`, `workflowGraph(workflow)` builds the graph from JSON and `nodeStatus` shows progress from durable run data.

**Review the code before using `--trusted`.** Workflow JavaScript can run during validation, dry runs and execution. The CLI runs it in your process without a sandbox.

<details>
<summary><strong>Inspect, validate and dry-run a packaged workflow</strong></summary>

After the npm install above, copy the release notes example. It extracts each change and summarizes the migration. The first command after copying the file only reads its structure.

```sh
cp node_modules/@parcha/agentrun-dsl/skills/author/examples/review-release-notes.json workflow.json
npx @parcha/agentrun-dsl@latest inspect workflow.json
npx @parcha/agentrun-dsl@latest validate workflow.json --trusted
npx @parcha/agentrun-dsl@latest dry-run workflow.json --trusted
```

The dry run exercises every node with synthetic data.

```json
{
  "ok": true,
  "status": "passed"
}
```

The demo has a different outcome. `npx @parcha/agentrun-dsl@latest example demo.json` saves its workflow, refusing to overwrite a file. A synthetic answer triggers the confidence gate and skips queue selection.

```sh
npx @parcha/agentrun-dsl@latest dry-run demo.json --trusted --strict
```

```json
{
  "ok": true,
  "status": "not_run",
  "skipped": [
    "escalated:human_review@triage on synthetic values"
  ]
}
```

A `not_run` result exits 0 by default and 3 with `--strict`. A failed check exits 1. Both `validate` and `dry-run` accept an optional input JSON file after the workflow filename. Without it, `dry-run` generates input from the schema or starts with `{}` if there is no input schema. Use `inspect` or `demo` with `--json` for machine-readable output.

</details>

<details>
<summary><strong>Use the CLI to run a deterministic workflow</strong></summary>

The `agentrun-dsl` CLI provides `demo`, `example`, `inspect`, `validate`, `dry-run` and `run`. The last command supplies no adapters. Use it for a self-contained workflow such as this sum. Save it as `total.json`.

```json
{
  "v": 2,
  "name": "total",
  "schemas": {
    "Input": { "type": "object", "properties": { "items": { "type": "array", "items": { "type": "number" } } }, "required": ["items"] },
    "Output": { "type": "object", "properties": { "total": { "type": "number" } }, "required": ["total"] }
  },
  "input": { "schemaId": "Input" },
  "output": { "schemaId": "Output" },
  "root": { "node": "code", "label": "sum", "code": "(s) => ({ total: s.items.reduce((a, b) => a + b, 0) })" }
}
```

Save this as `total.input.json`.

```json
{ "items": [1, 2, 3] }
```

```sh
npx @parcha/agentrun-dsl@latest run total.json total.input.json --trusted
```

The status is `complete`. The output includes the input and the new field.

```text
  "output": {
    "items": [
      1,
      2,
      3
    ],
    "total": 6
  }
```

For the packaged examples, use `runWorkflow` in JavaScript. `review-release-notes.json` needs `runNode`, `evidence-gate.json` needs `runJudge`, and `read-file.json` and `read-source-decision.json` need `runEffect`. The last one also needs `runJudge`. A missing adapter raises an error naming it and the node.

</details>

[Build a workflow](https://github.com/Parcha-ai/agentrun/blob/main/docs/authoring.md) · [Connect your application](https://github.com/Parcha-ai/agentrun/blob/main/docs/host-integration.md) · [Browse examples](https://github.com/Parcha-ai/agentrun/blob/main/docs/examples.md) · [Open the Playground](https://console.agentrun.ai/#/playground)

## Connect your own tools and models

Your application controls permissions, budgets, file delivery, idempotency and activation. A workflow can ask for a tool. Only the host can grant it. The core needs no model SDK or API key.

The three adapters in `WorkflowDeps` connect the interpreter to your application.

- **`runNode`** handles `agent`, `decide`, `extract` and `report`. Forward `kind`, `label`, `system`, `user`, `schema`, `tools` and `signal` to your agent. Return a record that satisfies the schema.
- **`runJudge`** handles `judge`, `pick`, `sift`, judged `route` nodes and `ask` predicates. Read `label`, `kind`, `state` and `questions`. Return an object containing `answers`.
- **`runEffect`** handles `call`. Use `node`, `input`, `attempt`, `idempotencyKey` and `signal`. Return the tool result.

<details>
<summary><strong>Run the release notes example with no key</strong></summary>

Save this as `run.mjs` in the project where you installed the package. The host supplies a fixed answer for each model step. AgentRun still checks both schemas.

```js
import { readFileSync } from 'node:fs';
import { runWorkflow } from '@parcha/agentrun-dsl';

const dir = 'node_modules/@parcha/agentrun-dsl/skills/author/examples/';
const workflow = JSON.parse(readFileSync(dir + 'review-release-notes.json', 'utf8'));
const input = JSON.parse(readFileSync(dir + 'review-release-notes.input.json', 'utf8'));

// deps holds the adapters your application supplies. This runNode answers each
// model step with a fixed record instead of calling a model.
const deps = {
  async runNode({ label, user }) {
    const state = JSON.parse(user); // the node's projected state, as JSON text
    if (label === 'extract-change') {
      return { breakingChange: state.text, migrationAction: 'Follow the release note.' };
    }
    return { summary: `${state.changes.length} breaking changes.`, changes: state.changes };
  },
};

const result = await runWorkflow(workflow, input, deps);
console.log(result.status, result.output.summary);
```

```sh
node run.mjs
```

```text
complete 2 breaking changes.
```

Return `{}` from the first step and the run throws `submission does not satisfy schema "Change"`. Omit the adapter and it throws `extract node "extract-change" requires runNode`.

</details>

### A judge on any model

Use [`@parcha/agentrun-jev`](https://github.com/Parcha-ai/agentrun/blob/main/packages/jev/README.md) for live judgments through TypeSafe’s Jev service. To use another model, implement `runJudge` or adapt a [decision provider](https://github.com/Parcha-ai/agentrun/blob/main/docs/host-integration.md) with `judgeFromProvider`.

<details>
<summary><strong>Test a confidence gate with a fixed probability</strong></summary>

Save this as `judge.mjs`. The example asks a yes/no question. Each `noul` value is the probability of a yes.

```js
import { readFileSync } from 'node:fs';
import { runWorkflow } from '@parcha/agentrun-dsl';

const dir = 'node_modules/@parcha/agentrun-dsl/skills/author/examples/';
const workflow = JSON.parse(readFileSync(dir + 'evidence-gate.json', 'utf8'));
const input = JSON.parse(readFileSync(dir + 'evidence-gate.input.json', 'utf8'));

// A yes-probability for every question, as a noul answer.
const runJudge = async ({ questions }) => ({
  answers: Object.fromEntries(Object.keys(questions).map(id => [id, { type: 'noul', noul: 0.95 }])),
});

const result = await runWorkflow(workflow, input, { runJudge });
console.log(result.status, result.output?.accepted);
```

```sh
node judge.mjs
```

```text
complete true
```

The workflow’s code accepts a probability of at least 0.90. Change `0.95` to `0.5` and it prints `escalated undefined`.

</details>

### Durable runs

Use `@parcha/agentrun-dsl/recovery` to resume a run after a process exits. `openRecovery(store, workflow, { key })` opens a journal. `withRecovery(driver, deps)` wraps the adapters. Choose `fileStore(directory)` for disk or `memoryStore()` for memory.

Reopen the same key with the same workflow and input. Committed steps come from the journal. A completed run invokes no adapters. An in-flight tool call has an unknown outcome after a crash, so the driver refuses to repeat it unless your `reconcile` option settles it. The journal keeps effect arguments as supplied. Redact secrets before passing them to an effect.

<details>
<summary><strong>Stop before the last step commits, then resume twice</strong></summary>

Save this as `durable.mjs` in a fresh project with the package installed.

```js
import { readFileSync } from 'node:fs';
import { runWorkflow } from '@parcha/agentrun-dsl';
import { openRecovery, withRecovery, fileStore } from '@parcha/agentrun-dsl/recovery';

const dir = 'node_modules/@parcha/agentrun-dsl/skills/author/examples/';
const workflow = JSON.parse(readFileSync(dir + 'review-release-notes.json', 'utf8'));
const input = JSON.parse(readFileSync(dir + 'review-release-notes.input.json', 'utf8'));

let calls = 0;
const runNode = async ({ label, user }) => {
  calls += 1;
  if (process.env.CRASH && label === 'summarize-migration') process.exit(1); // dies before the last step commits
  const state = JSON.parse(user);
  return label === 'extract-change'
    ? { breakingChange: state.text, migrationAction: 'Follow the release note.' }
    : { summary: `${state.changes.length} breaking changes.`, changes: state.changes };
};

const driver = await openRecovery(fileStore('./run-journal'), workflow, { key: 'release-review' });
try {
  const result = await runWorkflow(workflow, input, withRecovery(driver, { runNode }));
  console.log(result.status, `model steps run this time: ${calls}`);
} finally { await driver.close(); }
```

Run `CRASH=1 node durable.mjs` in a POSIX shell. It intentionally exits 1 and leaves a `run-journal/` directory. Run the next two commands separately.

```sh
node durable.mjs
node durable.mjs
```

```text
complete model steps run this time: 1
complete model steps run this time: 0
```

The journal rejects a change to the workflow or input. To rerun the workflow on fresh input, use a new key. Your host chooses where to store the journal and when to resume. See [Recovery and versions](https://github.com/Parcha-ai/agentrun/blob/main/docs/host-integration.md#recovery-and-versions).

</details>

## Public API

Import the core from `@parcha/agentrun-dsl`. The [package entry point](https://github.com/Parcha-ai/agentrun/blob/main/packages/dsl/src/index.ts) lists every export. Choose a group to see the functions and types.

<details>
<summary><strong>Typed authoring</strong></summary>

`defineWorkflow`, `runTypedWorkflow`, `WorkflowSchemaConversionError`. `StandardJSONSchema`, `AuthoringSchema`, `TypedWorkflow`, `WorkflowInput`, `WorkflowOutput`, `TypedWorkflowRunResult`.

</details>

<details>
<summary><strong>Structural inspection</strong></summary>

`inspectWorkflow`, `formatWorkflowTree`. `WorkflowInspection`, `WorkflowInspectionNode`. Reads structure and capability requirements without semantic validation or code probes.

</details>

<details>
<summary><strong>Run and inspect</strong></summary>

`runWorkflow`, `validateWorkflow`, `workflowSha256`, `dryRunWorkflow`. Core contracts `Workflow`, `WorkflowNode`, `WorkflowDeps`, `WorkflowRunResult`, `ValidationIssue` and `ValidationCode` (each validation error's JSON Pointer and rule), plus the named node, predicate, effect, effort and result types.

</details>

<details>
<summary><strong>Recognize outcomes</strong></summary>

`WorkflowInvalidError`, `WorkflowInputInvalidError`, `WorkflowOutputInvalidError`, `WorkflowVerificationError`, `EffectFailure`, `EffectDeadlineExceededError`, `EffectOutcomeUnknownError`, `EscalationSignal`. A concurrent failure may contain typed outcomes in `AggregateError.errors`. Inspect them before deciding whether an effect is safe to retry.

</details>

<details>
<summary><strong>Build judgment adapters</strong></summary>

`compileQuestions`, `validateAnswers`, `answersToValue`, `answersSidecar`, `answerConfidence`, `deriveConfidence`, `completeConfidence`, `refusedQuestions`, `SYSTEM_ONE_LIMITS`, `SystemOneError`. `SystemOneQuestion`, `SystemOneAnswer`, `SystemOneResult`, `SystemOneRetryClass`, `CompiledQuestions`, `AnswersSidecar`, `ConfidenceSource`.

</details>

<details>
<summary><strong>Plug in a decision model</strong></summary>

`judgeFromProvider` (a `DecisionProvider` as `runJudge`), `checkCapabilities`, `DecisionProviderError`. `DecisionProvider`, `DecisionCapabilities`, `DecisionRequest`, `DecisionContext`, `DecisionOutcome`, `DecisionEvidence`, `ProviderAnswer`, `CostBasis`. `@parcha/agentrun-dsl/testing` has `registerDecisionProviderConformance`, a suite covering exact answers, unknown costs, typed errors, cancellation, deadlines, key handling, capability limits and refusals. Jev's provider is `jevProvider` in `@parcha/agentrun-jev`. Parallel's is in `@parcha/agentrun-decisions`.

</details>

<details>
<summary><strong>Integrate a host</strong></summary>

`runWorkflowSlice`, `assertWorkflowCapabilities`, `desugarWorkflow`, `resolveSchemaForWorkflow`, `stageSchemaForNode`, `submissionSchemaForNode`, `mergeStageDelta`, `REPORT_SCHEMA`, `SHELL_RESULT_SCHEMA`, `getPath`, `predicateMatches`, `deniedGlobalReferences`.

</details>

<details>
<summary><strong>Author workflows</strong></summary>

`authorContract`, `renderAuthorContract` (text and sha256), `renderAuthorHostAddendum`, `authorWorkflow`, `applyHostOutputTypes`, `authorSkillDirectory`, `loadAuthorReference`, `loadAuthorSkillBundle`. `AuthorHostAddendum`, `AuthorWorkflowOptions`, `AuthoredWorkflow`, `CandidatePolicyOptions`. The package ships one author contract and the `skills/author` skill. A host adds only an addendum. See [the author contract](https://github.com/Parcha-ai/agentrun/blob/main/docs/authoring.md#one-author-contract).

</details>

<details>
<summary><strong>Language vocabulary</strong></summary>

`GENERATIVE_NODE_KINDS`, `JUDGMENT_NODE_KINDS`, `NODE_FIELDS`, `HOST_NODE_FIELDS`, `IGNORED_NODE_FIELDS`, `WORKFLOW_PREDICATES`, `MECHANICAL_PREDICATES`, `PREDICATE_FIELDS`, `FIELD_TYPES`, `EFFORT_LEVELS`, `THINKING_LEVELS`, `MODEL_TIERS`, `AGENT_CONTEXTS`, `CALL_TRANSPORTS`, `CALL_RETRY_CLASSES`, `EFFECT_FAILURE_CODES`, `PROSE_ARTIFACT_TYPES`. `WorkflowNodeKind`, `WorkflowPredicateName`, `FieldType`. The validator and the author contract read these same constants.

</details>

<details>
<summary><strong>Test without a model</strong></summary>

`synthesizeInstance`, `synthesizeAnswers`, `DryRunOptions`, `DryRunResult`. Synthetic answers test mechanics. Evaluating judgment quality requires real cases. A dry run stops after `maxSteps` synthetic steps (10,000 by default) or at its `signal`, with `skipped` saying so.

</details>

### Contracts and execution

`runWorkflow` returns a schema-validated output with TypeScript type `unknown` on completion, or an escalation. `defineWorkflow` binds Standard JSON Schema contracts, including supported Zod schemas, to a frozen v2 document. `runTypedWorkflow` infers input and output types from the original document and uses the same interpreter. Intermediate state paths are checked at run time. Use `runWorkflow` for copies or deserialized documents.

Raw JSON schemas keep `unknown` boundary types. The core has no runtime Zod dependency. It rejects Zod transforms, refinements, defaults and coercion. Other providers must represent their contracts faithfully.

<details>
<summary><strong>Code execution, effect failures and retry timing</strong></summary>

The default executor runs `code` in the host process. Shadowing common globals provides no isolation. For untrusted authors, provide `deps.runCode` with appropriate isolation. It receives the node, state and transform context. The interpreter applies the same patch rules and state checks without executing the code itself, including validation probes. `dryRunWorkflow` accepts the same option. For separate synchronous validation, pass `{ executeCode: false }` to `validateWorkflow`, as both runners do when given `runCode`. Use `deniedGlobalReferences` for linting only.

`EffectFailure.code` comes from `EFFECT_FAILURE_CODES`. An `effect.failed` event carries that code or `null` for other errors. Another typed error’s own code goes in `error_code`. `retry.on` accepts codes and retry classes.

A host can pass a provider’s parsed Retry-After as `EffectFailure.retryAfterMs`. The delay is the longer of that and `backoff_s` × attempt, capped by the poll window. The event records `retry_after_ms`. The host should bound third-party values because the engine imposes no other ceiling.

</details>

<details>
<summary><strong>Workflow slices, child workflows and schema helpers</strong></summary>

`runWorkflowSlice` runs selected root steps against supplied state and optional seed data. It returns the slice state without checking the terminal output contract. Use `runWorkflow` to check the full run.

`getPath` reads dot-separated keys and canonical in-bounds array indexes. It returns `undefined` if a segment cannot be resolved. `predicateMatches` evaluates mechanical predicates only. Use `field_equals` with an explicit path for a stored label.

Schema helpers use the owning workflow’s catalog. `stageSchemaForNode` and `submissionSchemaForNode` name the same submission contract. Validate the submission before `mergeStageDelta` stores the declared fields under the node’s output key. Internal traversal, compilation, CSV, reference-file and input-normalization helpers are outside the package-root API.

Child workflows can nest inside maps, loops, routes, parallel branches and other children, and can contain those structures. Each child has isolated input, state and schemas. The parent owns terminal report and artifact delivery. Composed recovery requires a path-aware store. Adapters, events, checkpoint and recovery hooks receive `executionPath`. Host validation and durable cursor limits still apply.

</details>

### Subpaths

Import these entries under `@parcha/agentrun-dsl/`. The graph, edit, vocabulary, pointer-warning and system-one entries can run in a browser.

- `demo` — The support triage workflow and `runTriageDemo`.
- `schema` — Generated JSON Schema. In ESM use `import schema from '@parcha/agentrun-dsl/schema' with { type: 'json' }`. Omitting the attribute throws `ERR_IMPORT_ATTRIBUTE_MISSING`. CommonJS uses `require('@parcha/agentrun-dsl/schema')`.
- `vocabulary` — `WORKFLOW_NODE_KINDS`, `NODE_FIELDS` and the shared enumerations, including `AGENT_CONTEXTS`.
- `graph`, `edit` — Build, compare and edit workflow graphs in a browser or host.
- `pointer-warning` — `formatPointerWarning(code, pointer, message)` writes a warning. `parsePointerWarning(text)` returns `{ code, pointer, message }` or `null`.
- `system-one` — Pure typed-question functions. `compileQuestions(schema)` produces questions or explains why it cannot. `answersToValue(answers, questions)` decodes the answers.
- `author-references` — `AUTHOR_REFERENCES` and `AuthorReferenceName` for the bundled author skill.
- `recovery`, `recovery/testing` — Journal drivers, stores and recovery test helpers.
- `testing` — `registerDecisionProviderConformance` for provider implementations.

<details>
<summary><strong>Read a graph, find a specific iteration or compare revisions</strong></summary>

`@parcha/agentrun-dsl/graph` has no imports. It works in a static viewer. `workflowGraph(workflow)` returns `{ nodes, edges }` from the JSON alone.

- Each node has a `path`, `kind` and `label`. A call can include `via`. Decision nodes can also carry provider, model, question and image information. Its `path` is the same JSON Pointer used by inspection and validation, such as `/root/steps/1`, `/root/branches/<name>/body`, `/root/body` or `/root/workflow/root`.
- An edge is `{ from, to, kind }`. Its kind is `next` for a chain or a loop entering its body, `branch` for parallel branches, `route` for route branches, `item` for a map or `child` for a nested workflow.

`nodeStatus(graph, source)` reports `done`, `working`, `failed` or `not-run` from the recovery frame (the frozen snapshot’s `pin`), keyed map item records (`agentrun.items`) or both as `{ pin, items }`. Each iteration counts toward its body. By default the body is done when the map or loop is done. Pass `{ item: "<map path>/items/<index>" }` as a third argument to inspect one item on its own.

At the end, pass `{ pin, items, result }`. For an escalated result, `result.escalation.executionPath` identifies the node and enclosing containers to mark `escalated`. A map or loop on that path has ended, so finished work inside it counts as done. Without the result, only the recorded progress is visible.

`graphNodeOf(graph, executionPath)` returns `{ path, at }`. The `at` list gives each `{ kind: "item", index }` or `{ kind: "iteration", index }` from outermost to innermost. The engine inserts `items/<i>` before a map body and `iterations/<i>` before a loop body. It walks by node kind, so a route branch called `items` remains a branch. An unknown path returns `undefined`.

`graphDiff(prev, next)` matches nodes by `(kind, label)` when unique in both graphs, falling back to path otherwise. Inserting a step can move later steps without changing them.

| Result | Meaning |
| --- | --- |
| `added`, `removed` | New nodes at their next paths and deleted nodes at their previous paths. |
| `moved` | The same node at different paths, given as `{ prev, next }`. |
| `changed` | A different kind or label at a matched path. `{ prev, next, was, now }` gives both paths and both `{ kind, label }` pairs. |
| `rewritten` | The same kind and label with changed fields, given as `{ prev, next, kind, label }`. |
| `edges.added`, `edges.removed` | Edges unique to one graph in that graph’s paths. |

The node’s `changeCheck` detects rewrites using eight hex digits of FNV-1a over its canonical JSON fields, excluding children. Use `workflowSha256` for a revision digest.

</details>

<details>
<summary><strong>Edit a document and inspect fields in scope</strong></summary>

`@parcha/agentrun-dsl/edit` imports only the graph and vocabulary. Its pure functions take JSON documents and graph paths. Each edit returns `{ doc, moved, added, removed, changed }`. Unchanged subtrees are shared with the input. `moved` maps old paths to new paths and the other lists identify nodes added, removed or changed in their own fields.

- **Locate and arrange.** `locate(doc, path)` names the parent and slot. Use `insert(doc, parentPath, slot, index, node)`, `remove(doc, path)`, `move(doc, fromPath, toParentPath, slot, index)` or `duplicate(doc, path)`. Slots are `steps`, `branches`, `body`, `branches/<name>/body`, `workflow/root` or `root` under `""`. A move counts gaps between steps before moving.
- **Group.** `wrap(doc, paths, kind)` creates a map, loop, route, parallel node or chain. `unwrap(doc, path, branch?)` reverses a grouping. `addBranch(doc, path, node, name?)` and `removeBranch(doc, path, branch)` edit branches.
- **Edit.** Use `setField(doc, path, field, value)`, `rename(doc, path, name)`, `renameKey(doc, path, name, options?)` and `renameBranch(doc, path, from, to)`. `editableFields(node)` and `requiredFields(node)` list the fields.
- **Fill in.** `freshName(doc, base)` finds a free name, adding `_2`, `_3` and so on. `placeholderNode(doc, kind)` creates a minimal leaf with `FIELD_PLACEHOLDERS`. `validateWorkflow` flags placeholders such as a missing `itemsPath`, `valuePath` or `until` predicate.
- **Validate.** An edit that breaks structure throws `EditError` with a `code` from `EDIT_ERROR_CODES` and a `path`. It writes nothing. Run `validateWorkflow` to check references and completeness after editing.

**Names and references**

When a label is the output key, `rename` updates placeholders and state paths in scope. `renameKey` updates the node’s `as` or its implicit output key. Pass `{ field: "failedAs" }` for a map’s failure key. A code node without `as` writes a non-record under its label. A returned record writes its own keys, so changing the label cannot rename them. Duplicating a parallel branch that writes the same record keys will fail at run time.

`rename` and `duplicate` leave code and shell sources intact. Their `mentions` list identifies sources that may use a renamed key, including its engine-owned `$` keys. `renameBranch` carries `otherwise` and `unsure` along. Update any separate comparisons or stored routing values yourself.

Editors refuse `Object.prototype` keys and `prototype` for labels, state keys and branch names. A slash in a label would collide with child step names. `duplicate` replaces those slashes with underscores. Validation reports `NODE_FIELD_INVALID`. Stored documents run with `reservedNames: "warn"` and return `reserved` warnings as `{ path, field, name }`. The engine reads only own keys. An actual duplicate at a point that requires unique names, such as frozen recovery, still fails.

**Schemas and state**

- `setBranchCriteria(doc, path, branch, criteria)` sets criteria on a judged route. Pass `undefined` to remove them.
- `setSchema(doc, id, schema, scope?)` edits a schema at the root or in the child at `scope`. `schemaUsers(doc, id, scope?)` lists pointers to input and output contracts, `out`, `verify.out` and `$ref` references to `#/definitions/<id>`. Remove references before deleting a schema with `undefined`.
- `setWorkflowField(doc, field, value)` edits input or output contracts. Set `schemaId` and optionally the output `path`. An `undefined` input removes it.
- `outputNames(doc)` lists input keys and outputs visible outside map bodies and children, including the terminal keys `report_markdown` and `artifact`. `namesInScope(doc, path, field?)` lists `{ name, from }` with the source pointer, `input` or `engine` for `item` and `item_index`. Scope depends on the field, including `resultPath`, `until`, `verify`, `describe` and `workflow`. For a code node without `as`, both list the record keys its source names. Neither helper can infer a key the source does not name, or the keys of an input schema without properties.
- `readsOf(doc, path)` lists placeholders and path reads as `{ pointer, name }`. `openPlaceholderAt(text, offset)` detects an unfinished placeholder at the cursor.

</details>

## Bounds

The validator enforces these structural limits and minimums. Authors can raise iteration counts and deadlines without an engine-defined maximum. Hosts can impose their own budgets.

| Setting | Bound |
| --- | --- |
| Document traversal | At most 100,000 visited values and 128 levels of object nesting. Cycles, accessors and proxies rejected |
| `loop.maxIters` | Integer ≥ 1 |
| `loop.expect_iters` | Optional integer ≥ 1. The gate uses this estimate to price the loop and defaults to the minimum. |
| `verify.maxDrives` | Integer ≥ 1. Default 2 |
| `call.deadline_s` | Required. A finite number greater than 0 seconds |
| `call.retry.attempts` | Integer ≥ 1, including the first attempt |
| `call.retry.backoff_s` | Finite number ≥ 0 |
| `call.poll.interval_s` | Finite number, at least 0.1 seconds (busy-loop guard) |
| `call.poll.deadline_s` | Finite number, at least the call deadline |
| Choice options / route branches | At most 240. `pick.allowNone` reserves one option |
| Score rubric | 2–10 levels, indexed from 0 |
| Questions per request | Default 256 |
| Judge state | No default byte limit |
| Jev context | Provider token limit and any host byte limit |

The host can set `WorkflowDeps.maxQuestionsPerRequest` and `WorkflowDeps.maxStateBytesPerRequest`. The byte limit uses the UTF-8 size of JSON.

The question limit applies **after** collection expansion. For `sift`, multiply the item count by the questions per item. The host sets this budget independently of provider limits. If a sift exceeds either the question or state limit, AgentRun splits it in order and runs up to four requests at once. Each request carries the shared state and just its own items.

### Probabilities and refusals

System One is TypeSafe’s typed-question interface. A `noul` answer is a probability from 0 to 1. `answersToValue` maps probabilities of at least 0.5 to `true`. Noul confidence is `2 × |probability − 0.5|`.

Choice and score confidence normally comes from the adapter. If probabilities arrive without confidence, `completeConfidence` derives the value. For a choice it uses `(p − 1/n) / (1 − 1/n)` for the selected option. For a score it uses one minus the weighted distance from the most likely level divided by the corresponding distance for an even spread, floored at zero. The receipt records the source in `confidence_source`. These values carry no calibration guarantee.

- **Refusal.** `{ "type": "refusal" }` escalates for human review with kind `DECISION_REFUSED` (`decision_refused`), stage `decision`, the label and state. The request receipt is `failed`. A route with an `unsure` branch takes it instead and returns `{ branch: null, taken, unsure: true, refused: true }`. In either case the receipt lists `refused` questions. Calling `answersToValue` on a refusal raises `SystemOneError` with reason `refusal`.
- **Lost response.** A provider’s `outcome_unknown` means the request went out but its result was lost. The run escalates with kind `decision_interrupted` at stage `decision`. AgentRun records the cost from the error and does not repeat the request.

## License

[Apache-2.0](https://github.com/Parcha-ai/agentrun/blob/main/packages/dsl/LICENSE) · [NOTICE](https://github.com/Parcha-ai/agentrun/blob/main/packages/dsl/NOTICE)
