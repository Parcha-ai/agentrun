# Agent instructions

For coding agents working in this repository. [CONTRIBUTING.md](CONTRIBUTING.md) is the authority where the two differ.
To add AgentRun to another project, use [docs/agent-instructions.md](docs/agent-instructions.md) instead.

AgentRun is a workflow language for agents a host already runs. A workflow is a JSON document (or TypeScript builder
output) of typed nodes; the interpreter executes it and calls back into the host for every model call and side effect.

## Layout

`packages/dsl` holds the types, validator and interpreter (`src/workflow.ts`); `packages/serve` the v2 API and runner;
`apps/console` the console, outside the workspaces with its own lockfile; `spec/` the Lean and TLA+ models. Read a
package's row in [docs/repository-layout.md](docs/repository-layout.md) and its README before changing it.

## Setup and checks

Node 24.22.3 or newer and pnpm 12.22.0.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run test:affected   # the tests near your change: what CI runs on the pull request
pnpm --filter @parcha/agentrun-dsl test   # one package
```

- Do not run every suite (`pnpm run check`, `pnpm test`) before a push: the merge queue runs all of them on the merged
  commit, and a pull request runs only the checks its changes need ([CONTRIBUTING.md](CONTRIBUTING.md#what-ci-runs)).
- Package suites import `dist/`, so rebuild before running one file with `node --test`; a file of
  `packages/serve` also needs its guard ([the command](CONTRIBUTING.md)).
- After changing workflow types: `pnpm run build`, then `node scripts/generate-schema.mjs`,
  `node scripts/generate-author-contract.mjs` and `node scripts/generate-author-references.mjs`.
- Change dependencies with pnpm, never by editing `pnpm-lock.yaml`. Then run `pnpm run export:source` and commit
  `docs/dependencies.md` and `scripts/dependency-licenses.json`; CI fails on a stale one and `pnpm run check` does not
  catch it. Licenses and install scripts:
  [docs/repository-layout.md](docs/repository-layout.md#toolchain-and-dependencies).
- Packaging changes: `pnpm run export:source` and `pnpm run verify:source`.

## The host boundary

The engine is policy-agnostic and reaches the outside world only through `runNode` (generative nodes, in the host's
agent), `runJudge` (typed questions) and `runEffect` (`call` nodes: tool, executor, shell). Provider configuration, SOP
text, budgets and application policy stay in the host or in the workflow document, never in the interpreter. The engine
never reads node `metadata`.

Jev answers one focused semantic question per property, with probabilities. Give it the original source text, not an
agent's paraphrase. Code does exact work, agents do open-ended research, thresholds live in the workflow, and
uncertainty escalates or takes an explicit fallback.

## Models

- When validation, state paths, branch merges, loops or desugaring change, add a TypeScript regression test whose
  expected result was chosen independently of the implementation, update the Lean model where it is affected, and run
  [these checks](CONTRIBUTING.md#changing-workflow-behavior).
- A change to modeled recovery behavior (the recovery hooks in `workflow.ts`, the `RecoveryStore` contract, a driver
  over it) changes the TLA+ model and its mutants in the same pull request, plus `Frozen.lean` for a driver, or the pull
  request says why the model does not move. Run [these checks](CONTRIBUTING.md#changing-recovery-behavior). Never
  delete a property that breaks: fix the code, or record the counterexample with a test that reproduces it.

## Rules

- For a behavior change, add a test that fails before the change and asserts what the caller depends on. Mock at
  adapter boundaries.
- Structural checks (shape, schema, reachability, state paths) belong in the validator; meaning belongs in a typed
  question. A heuristic patched a second time for new phrasing should become a question.
- Make failures observable: keep evidence, provenance, limits and cancellation. Never rerun an uncertain effect blindly.
- Never edit a fixture, check or threshold just to make a changed implementation pass, and never let a candidate
  rewrite its own verifier.
- A generative node's `sopSection` lists every SOP section its decision depends on, and merged nodes inherit the union.
  Don't paraphrase policy into `instructions`.
- Extend the existing node, adapter and lifecycle interfaces before adding a mechanism. Delete superseded machinery only
  after its replacement passes.
- Record each change in a fragment, `changes/<slug>.md` ([changes/README.md](changes/README.md)). Never edit an
  `Unreleased` section of a `CHANGELOG.md`.
- Before a pull request goes to the maintainer, its author runs the ship-pr skill (`.agents/skills/ship-pr/SKILL.md`).
  Locally, run the affected tests and the proofs CI does not run. Stack workers prepare only; the coordinator owns
  authorized maintainer approval and queue submission.
- This repository is public. Everything pushed is published: code, tests, fixtures, `changes/`
  fragments, commit messages, branch names, issues, pull request titles and bodies, and review replies.
  Keep out of all of them: machine paths, internal hostnames and credentials; anything from a hosted
  deployment, such as run, agent, workspace, account or key IDs, agent, customer or person names,
  prompts, tool answers, run files, versions in service, costs and usage; and links to internal
  tools (chat, trackers, error monitoring, consoles). Describe a production failure as a
  reproduction a reader can run from this repository, with made-up names. `pnpm run
  export:source` rejects many of these in files; nothing checks commit messages or pull request
  text, so reread them before every push and before opening a pull request.
- Never publish from a local machine. Releases go through [docs/releasing.md](docs/releasing.md).
- Report vulnerabilities as described in [SECURITY.md](SECURITY.md), never in a public issue.
