# Agent instructions

Guidance for coding agents working in this repository. [CONTRIBUTING.md](CONTRIBUTING.md) is the
authority where the two differ. To add AgentRun to another project, use
[docs/agent-instructions.md](docs/agent-instructions.md) instead.

## What this is

AgentRun is a workflow language for agents a host already runs. A workflow is a JSON document (or
TypeScript builder output) of typed nodes; the interpreter executes it and calls back into the host
for every model call and side effect, while the host keeps its tools, models, permissions, budgets
and delivery.

## Layout

Each package's README is its API reference. A package with no dependency on the others: `pi-browser`.

| Path | What an agent must know |
| --- | --- |
| `packages/dsl` | `@parcha/agentrun-dsl`: types, validator, interpreter (`src/workflow.ts`), CLI (`agentrun-dsl`). Node reference: `skills/author/references/language.md`, generated from `src/author.ts` (edit the source); judgment design: `jev-decisions.md` beside it. `schema/workflow.schema.json` is generated too |
| `packages/jev` | `runJudge` adapter for Jev, and `jevProvider` (Jev as a `DecisionProvider`) |
| `packages/pi-browser` | packages/pi-browser is the source; other repos copy FROM it. Real-Chrome suites run only in the `real-chrome` CI job (`pnpm --filter @parcha/pi-browser run test:chrome`) |
| `packages/import` | `@parcha/agentrun-import`: readers for the coding-agent sessions under a home (Claude Code, Codex, pi) into serve's Session shape. A source is a `Reader` in `src/readers/` (`discover(home, env)` to locators `{ file, id? }`, `read(locator, cursor?)` to sessions and an opaque cursor), one line in the registry `src/readers/index.ts`. `normalizeUsage` is the one token reading (input excludes cache). `dist/cli.js <home> --known-answer` prints per-session totals, numbers only. Depends on no workspace package; `serve` depends on it at runtime |
| `packages/web` | `@parcha/agentrun-web`: serve's `web_search` and `web_fetch` machinery (providers, breakers, the per-run page cache, the direct fetch, Parallel's prices). The entry is what a caller of `createWeb` names; what only a server imports is in `./server`. Imports no workspace package, pi package or vendor SDK: the provider order, keys, public-host guard (`Guard`, serve passes pi-browser's `publicFetch`, `publicCheck` and `readPage`), cap (`Pay`) and refusal words come in through `WebConfig` or a function's options. pi-browser is a dev dependency, for its tests only; `serve` depends on it at runtime |
| `packages/serve` | v2 API at `/v2`, on loopback port 7340 by default, over one store; a runner (`src/runner/`, beside the server by default) claims and runs each run; `--faux` needs no key and its tests use it |
| `packages/decisions` | Third-party decision models as `DecisionProvider`s (the seam and its conformance suite, `./testing`, are in `dsl`): `parallelProvider` for Parallel Decisions, key `PARALLEL_API_KEY` by name. A paid request is never re-sent unasked; a failure after sending is `outcome_unknown` and escalates as an interrupted decision. Tests use a fake fetch; `test/parallel.live.test.mjs` runs only with the key. Depends on `dsl` alone |
| `packages/run-adapters`, `run-adapters-claude-agent`, `run-adapters-codex` | Host-neutral (`scripts/check-package-imports.mjs`). Code taken from vercel-labs/durable-harness is AgentRun's own since the port froze (2026-11-07): edit it in place. `vendor/durable-harness/UPSTREAM.json` records where each copy came from, each copy keeps its three-line header, and NOTICE keeps the attribution (`scripts/vendor-durable-harness.mjs` checks both). The Claude adapter pins an exact SDK/CLI pair, the Codex adapter Codex 0.164.0 (its key-holding proxy forwards only `POST /v1/responses`); their real-binary `test/tool-off.test.mjs` skips locally without the binary, and CI sets `AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY=1` and `AGENTRUN_CODEX_REQUIRE_BINARY=1` so it fails instead |
| `packages/eve` | Held. Additive extension for existing eve agents; pins eve 1.0.0 and supplies checked learning while retaining original execution. Its package metadata preserves DSL assets. `scripts/verify-eve-package.mjs` checks installed archives in a separate production-build consumer |
| `spec/lean`, `spec/receipts` | Lean model plus conformance corpus; TLA+ model `Receipts.tla` (see Models of recovery) |
| `examples/` | Offline (`pnpm run test:examples`, `*-live.test.mjs` included); runs with real keys are opt-in. Index: `docs/examples.md` |
| `apps/console` | The server's console (React, Vite, Tailwind), outside the workspaces with its own lockfile; `packages/serve` serves its build. Before any change someone sees, read [docs/console-design-system.md](docs/console-design-system.md): colours, sizes, layers and durations are tokens in `src/tokens.css`, and controls and messages are the primitives in `src/components/ui`. `pnpm test` in `apps/console` holds both. `pnpm run storybook` serves the catalogue to agents over MCP at `http://127.0.0.1:6006/mcp` |
| `changes/`, `docs/`, `scripts/` | Changelog fragments; guides (`guide.md`, `authoring.md`, `host-integration.md`, `releasing.md`); generation and verification scripts |

The workspace packages share one version unless explicitly given their own version line. `"private": true` holds `eve`: built, tested,
verified and versioned like the rest, never published; removing the flag lifts a hold. Release order: `scripts/release-preflight.mjs`.

## Setup and checks

Use Node 24.22.3 or newer (the packages' `engines`, Node's November 2026 security release; `.nvmrc` pins 24.22.3)
pnpm 12.22.0 installs the repository (package.json's `packageManager`; `corepack enable` or
`npm install --global pnpm@12.22.0` puts it on PATH), and npm 11 (CI pins 11.21.0) is the consumer the package checks
install into. `scripts/check-node.mjs` refuses anything older, patch included, which covers Node 23 and
24.0-24.1, which have no `import.meta.main`. A script in `scripts/`
decides it is the command with `isMain(import.meta)` (`scripts/is-main.mjs`), which refuses the command on such a Node
instead of exiting 0 having done nothing.
Change dependencies with pnpm (`pnpm add`, or a manifest edit then `pnpm install`), never by editing `pnpm-lock.yaml`;
`node_modules` is hoisted as npm's was (`nodeLinker: hoisted` in `pnpm-workspace.yaml`), and a workspace package names
another at its exact version, never `workspace:`, so the manifests publish as written. Then `pnpm run export:source`
(`node scripts/export-source.mjs --licenses` first when it names a package with no recorded license) and commit
`docs/dependencies.md` and `scripts/dependency-licenses.json`: CI's `check-generated.mjs` fails on a stale one and
`pnpm run check` does not catch it. A dependency with an install script fails the install until `allowBuilds` in
`pnpm-workspace.yaml` names it.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm test
pnpm run check   # build, generated-file checks, typecheck, all tests, examples
pnpm --filter @parcha/agentrun-computer run build:daemon   # the computer daemon: Go builds it, else npm's same version when the daemon source matches; verify:packages needs it
pnpm run verify:packages   # packs each package into a clean consumer (install needs network; CI packages shard)
```

- Package suites import `dist/`, so rebuild before running one file with `node --test`.
- Tests use scripted adapters and need no credentials or network. Live examples are opt-in.
- After changing workflow types: `pnpm run build`, then `node scripts/generate-schema.mjs`,
  `node scripts/generate-author-contract.mjs` (reads `packages/dsl/dist/`) and
  `node scripts/generate-author-references.mjs`; `pnpm run check` fails on any stale output.
- Fragments are validated by `node scripts/changes.mjs --check --base origin/main` (CI step 1),
  which also fails any edit of an `Unreleased` section.
- Packaging changes: `pnpm run export:source` and `pnpm run verify:source`.

## The host boundary

The engine is policy-agnostic. It reaches the outside world only through three adapters:

- `runNode` runs generative nodes (`agent`, `decide`, `extract`, `report`, and `markdown` or
  `report` artifacts) in the host's agent. A file `artifact` only names a file an earlier shell call
  produced.
- `runJudge` answers typed questions (`judge`, `pick`, `sift`, `route`, `ask`, `verify`).
- `runEffect` performs `call` nodes (tool, executor, shell).

Provider configuration, SOP text, budgets and application policy stay in the host or in the workflow
document that travels with the task, never in the interpreter. Node `metadata` belongs to the host;
the engine never reads it.

## Jev

Jev (TypeSafe System One) returns typed answers with probabilities: a boolean's yes-probability, a
choice with confidence, or a leveled score. It writes no prose and calls no tools. Use it for one
focused semantic decision per property: select evidence, compare a claim to its source, choose a
route. Code does exact work (lookups, arithmetic, joins); agents do open-ended research. Give Jev
the original source text, not an agent's paraphrase. Thresholds live in the workflow (`gte`,
`route.unsure`, or a code gate on `<as>$answers`), and uncertainty escalates or takes an explicit
fallback. Live calls need `TYPESAFE_API_KEY` (or `OPENROUTER_API_KEY` with `provider:
"openrouter"`); tests never do.

## Lean

`spec/lean` is a contributor tool, not a runtime dependency. It proves properties of a model of the
interpreter, and the cases in `spec/lean/conformance/*.json` check that the model and TypeScript
agree on them. When validation, state paths, branch merges, loops or desugaring change:

1. Add a TypeScript regression test whose expected result was chosen independently of the
   implementation.
2. Update the Lean definitions or proofs if the model or its assumptions changed, and add a
   conformance case.
3. Run the Lean checks in [CONTRIBUTING.md](CONTRIBUTING.md#changing-workflow-behavior) (`lake
   build`, `lake exe conformance`, the validator sweep).

CI runs Lean separately from `pnpm run check`. Documentation-only changes don't need Lean.

## Models of recovery

`spec/receipts/Receipts.tla` (TLA+, checked by TLC with guard mutants) and
`spec/lean/AgentRunRecovery/Frozen.lean` (Lean) state what a recovery driver does with effects
across crashes, failed commits and the host's cancel (admit before dispatch, one dispatch per
effect, never resume a cancelled run).

**A change to modeled behavior changes the model in the same pull request.** When a change touches
what a model states (the recovery hooks in `workflow.ts`, the `RecoveryStore` contract, a driver
over it), update the TLA+ model and its
mutants (plus `Frozen.lean` for a driver) and run the checks in
[CONTRIBUTING.md](CONTRIBUTING.md#changing-recovery-behavior) (Java 11+ and `TLA2TOOLS` set to
`tla2tools.jar`; `lake build` runs in `spec/lean`), or say in the pull request why the model does
not move. A property that breaks is fixed in code or recorded with a test that reproduces its
counterexample, never deleted.

## Rules

- For a behavior change, add a test that fails before the change and asserts what the caller depends
  on. Mock at adapter boundaries.
- Keep semantic judgment in the model and execution invariants in code. Structural checks (shape,
  schema, reachability, state paths) belong in the validator; meaning belongs in a typed question. A
  heuristic patched a second time for new phrasing should become a question.
- Change one falsifiable thing at a time. A passing unit test or a model verdict does not prove a
  host integration works.
- Make failures observable: keep evidence, provenance, limits and cancellation. Never rerun an
  uncertain effect blindly.
- Never edit a fixture, check or threshold just to make a changed implementation pass, and never let
  a candidate rewrite its own verifier.
- A generative node carries the whole rubric it applies: `sopSection` lists every SOP section the
  decision depends on, and merged nodes inherit the union. Don't paraphrase policy into
  `instructions`.
- Extend the existing node, adapter and lifecycle interfaces before adding a mechanism. Delete
  superseded machinery only after its replacement passes.
- Document breaking changes and failure behavior in a fragment, `changes/<slug>.md` (see
  [changes/README.md](changes/README.md)); the release folds fragments into the changelogs. Never
  edit an `Unreleased` section of a `CHANGELOG.md`.
- Before a pull request goes to the maintainer, its author runs the ship-pr skill
  (`.agents/skills/ship-pr/SKILL.md`): one gate for every package, from a fresh base to CI and
  review threads.
- The ship skill (`.agents/skills/ship/SKILL.md`) orchestrates that gate, native stacks and
  explicitly authorized delegated maintainer approval. Stack workers prepare only; the
  coordinator owns approval and queue submission.
- This repository is public. Everything pushed is published: code, tests, fixtures, `changes/`
  fragments, commit messages, branch names, issues, pull request titles and bodies, and review replies.
  Keep out of all of them: machine paths, internal hostnames and credentials; anything from a hosted
  deployment, such as run, agent, workspace, account or key IDs, agent, customer or person names,
  prompts, tool answers, run files, versions in service, costs and usage; and links to internal
  tools (chat, trackers, error monitoring, consoles). Describe a production failure as a
  reproduction a reader can run from this repository, with made-up names. `pnpm run
  export:source` rejects many of these in files; nothing checks commit messages or pull request
  text, so reread them before every push and before opening a pull request.
- Never publish from a local machine. Releases go through the reviewed workflow in
  [docs/releasing.md](docs/releasing.md).
- Report vulnerabilities as described in [SECURITY.md](SECURITY.md), never in a public issue.
