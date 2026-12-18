# computer-bench

A benchmark of an agent's computer use. A task is data; the runner is generic; checks read the computer's real state
through the computer protocol before it is released; one grader judges what the checks can't; a report compares arms
(harness × surface × model) on the same tasks and seeds.

```
computer-bench validate suites/mac-dev suites/android-dev
computer-bench verify --suite suites/fake --out /tmp/cb/verify --seeds 1,2
computer-bench run --suite suites/fake --arms arms.json --out /tmp/cb/run --seeds 1,2,3 --grade never [--verified /tmp/cb/verify/verify.json]
computer-bench report /tmp/cb/run [--split heldout]
```

The fake backend runs the fake world (`src/fake-world.ts`) with the fake agents `fake-right`, `fake-wrong` and
`fake-null` as harnesses: the whole loop at $0. `--backend serve --serve <url>` runs on an AgentRun serve, once it has the
routes listed under [What serve needs](#what-serve-needs). Keys come from the environment only: `AGENTRUN_TOKEN` for
serve, `ANTHROPIC_API_KEY` or `OPENROUTER_API_KEY` for `--judge anthropic:<model>` or `--judge openrouter:<model>`.

## A task

A folder holding `task.json` ([schema](schema/task.schema.json)), an optional `rubric.md`, and any file a placeholder
names. `loadTask` validates the schema, then the rules a schema can't say (every placeholder names a param or a file,
check ids are unique, regexes compile, `exit` only on `exec.run`, a task whose checks are not sufficient has a rubric).

| field | what it is |
| --- | --- |
| `id`, `version`, `title`, `split` | `split` is `dev` (tune on it) or `heldout` (report on it, never tune on it) |
| `needs` | `os`, `kind` (`desktop`, `phone`, `sandbox`, `browser`: serve's kinds), `osVersion` (a prefix of hello's), `groups` the computer must have only when the task can't be done without them (a drag needs `input.pointer`), `apps` and `capabilities` (below). A task never says which tools the agent uses: the agent is given what the computer offers (its file ops through `read` and `write` among the agent's tools, [Arms](#arms)), so one suite compares code-mode, tools and vendor computer-tool agents |
| `needs.apps` | the apps the task can't be done without, by bundle id or package. Each entry is required; an entry that is a list is alternatives, any one of which will do (`[["com.google.android.deskclock", "com.android.deskclock", "com.sec.android.app.clockpackage"]]`: one clock, whoever made the phone). Read through `apps.list`, which lists the apps a person can open, so never a system service such as `com.android.systemui` |
| `needs.capabilities` | probes, each written as a check (not `answer`) whose `id` names what it proves the computer can do (`camera`): `take-selfie`'s reads `dumpsys media.camera` for a camera device. Same for every seed, so no placeholders |
| `exec` | `allow` (default) or `deny`: the task is done through the UI, so the agent is given no exec, processes or wasm group, and the oracle may use only `ui`, `input`, `screen` and `apps` (not `apps.install`), the path the agent must take. `loadTask` names the oracle call that breaks this |
| `params` | per-seed perturbations: `{pick: [...]}` (scalars, or objects read as `{{name.field}}`) or `{int: [lo, hi]}`; each param is picked from sha256(task, seed, name), so every arm sees the same values |
| `setup`, `teardown`, `oracle` | protocol calls: `{method, params, why, allow (error kinds that count as done), exit (exec.run's good exit codes)}` |
| `instruction` | what the agent is told |
| `exec` | `allow` (default) or `deny`: a task done through the UI. The agent gets no `exec`, `processes` or `wasm` group and no shell (on serve, its own agent with `computer.exec: false`). Every "In the X app, ..." task says deny |
| `budget` | `steps` (computer calls, not tool calls: a code-mode script of six calls spends six), `usd`, `wall_s` |
| `checks` | stage 1 (below) |
| `sufficient` | default true: the checks decide alone. False: the grader decides a run whose checks pass (a failing check still fails it), and `rubric` is required |
| `source` | a ported task's suite, id, revision, licence and changes |

Placeholders: `{{param}}`, `{{param.field}}`, `{{seed}}`, `{{nonce}}` (6 hex characters from task and seed: put it in
every name a task makes, so runs on a shared computer never meet) and `{{file:NAME}}` (the file's text, its own
placeholders filled). A placeholder always fills as text.

Checks, each `{id, kind, why}` plus its fields, all read through the protocol on the bench's channel:

| kind | reads | passes when |
| --- | --- | --- |
| `exec` | `exec.run` `argv` | `exit` (default [0]), and `stdout`/`stderr` match; an exit code in `infra` means it could not run (infra, never a fail) |
| `file` | `files.read` `path` | `exists`, and `text` matches |
| `ui` | `ui.observe` (full) of `app` | between `min` and `max` nodes match `find` (`role`, `name`, `value`, `flags`) |
| `app` | `apps.list` | `front` is in front, or `installed` is installed |
| `answer` | the agent's final answer | `text` matches |

A match is one of `equals`, `contains`, `matches`, `oneOf` or `empty`, with `not`, `trim` (default true) and `caseless`.

A `ui.act` call in setup, teardown or the oracle can't know a window's refs, so any slot that names an element
(`press`, `set`, `perform`, `click`, `into`, `scroll`) may hold `{"find": <ui query>}` instead. The runner observes the
call's target (full), puts in the ref of the first node that matches, and acts on that observation's state. A find
that matches nothing fails the call, and so does a ui.act whose step was refused or whose `expect` did not hold.

A good task starts from the opposite of its goal (so an agent that does nothing fails), names everything it makes with
the nonce, and has an oracle: the calls that solve it, which `verify` uses to prove its checks.

## The runner

`runBench` takes tasks, arms, seeds and a `Backend`, and for each seed × task × arm (in that order, so arms see a task
under the same conditions):

1. opens an episode: a computer claimed for the run, its bench channel, and the agent that will drive it;
2. reads `hello` and refuses a computer that is not what the task needs (os, kind, osVersion, a group the task can't
   be done without, the groups setup and checks need) before setup touches it, in one sentence naming what is missing;
3. reads the preconditions (record phase `precondition`): `needs.apps` through one `apps.list`, then each
   `needs.capabilities` probe. A missing app or a failing probe refuses the run as `skipped: needs com.android.chrome`
   (`needs one of a, b` for alternatives; `needs camera: <why>` for a probe), and a computer with no apps group is
   refused in words. A skip is never retried, and it is remembered for the bench run: the task's other runs are
   refused without opening a computer. An `apps.list` or a probe that could not run is infra;
4. runs setup; a setup that fails is infra;
5. runs the agent under its budget: the step budget answers `limit` past it and stops the agent, the wall budget aborts
   it, and a run that spent more than `usd`, or made more computer calls than `steps` (on serve, which runs a script's
   calls before the bench reads them), counts as `budget` whatever its checks say;
6. pings the computer on the bench's channel (phase `ping`, 15 s). No answer means it died during the agent's turn: the
   run is infra ("the computer stopped answering during the agent's turn") and runs again, before any check can
   score a dead computer as wrong. After a stop the bench made (the step or wall budget) a failed ping is expected,
   since serve's cancel lets the computer go, so the run stays `budget`, unless the bench saw the agent's calls lose
   the computer's stream before it stopped them (ordered by when the bench saw each answer, never by a driver's
   clock): then it is infra too;
7. runs the checks on the computer as the agent left it, then reads the tree and a last frame;
8. tears down and releases (always, once setup began);
9. grades, after the release: no computer waits on a model.

Outcomes: `pass`, `fail` and `budget` are scored; `infra` (the platform failed: no computer, a lost connection, a
computer that stopped answering, a check that could not run) is run again, up to `retries` (default 2), and never
scored; `refused` (the computer or the agent can't take the task, and `skipped: ` when a precondition failed) is
neither. A run stopped for its budget stays `budget` even when its checks can't run after the stop (serve's cancel lets
the computer go). `--mode null` runs no agent and `--mode oracle` runs the task's oracle on the bench's
channel: `verify` runs both and names every check that passes an untouched state or fails a solved one.

An `answer` check reads the agent's final answer without markdown emphasis (`**`, `__`, `*`, `_`, backticks) and
without thousands separators (a comma before exactly three digits: `103,190.70` reads `103190.70`), and so does its
`equals`, `contains` or `oneOf`. Nothing else: no fuzzy matching, no rounding.

`verify` writes `verify.md` and `verify.json`: a skipped task × seed is a proof of its own (`untouched` and `solved`
are `skipped`, `skipped_because` says why), counted apart: "N task × seed proofs: X right, Y skipped, Z not right".
Each proof names the task's version and folder sha256. `computer-bench run --verified <verify.json>` runs only the
pairs that file proves right for the task's folder as it is now. Every other pair is refused without opening a
computer, as `not verified for seed N` (with what verify found, or that it proved another version) or as its skip, and
the CLI says how many it left out.

The agent's calls go through a tap (`src/tap.ts`) that records them, keeps the budget, and denies a method outside the
groups the agent is given (exec on a phone is the bench's, not the agent's; on a task that says `exec: "deny"`, exec and
processes are taken out on every backend). After each act it takes a frame on the bench's channel: the whole screen
where the computer has the screen group, else the front window's image through `ui.observe` where `ui.image` is on. A
backend whose agent's calls are recorded elsewhere (serve's Timeline) reports them as steps instead.

Steps and turns. A step is one computer call; a turn is one tool call of the model's. A tools agent spends a turn per
call; a code-mode agent's script of six calls is six steps and one turn; a tool call that makes no computer call (a
search) is a turn and no step, recorded with phase `tool`. The step budget counts computer calls. Each result has
`steps` and `tool_calls`, and each agent step its `turn`.

Surfaces. The arm's `surface` is what its agent is given, not a label. On serve it is the agent's `computer.surface`
(see [Arms](#arms)). On the fake backend the tap is the surface: `tools` makes every call its own tool call, and `code`
offers `wire.script(fn)`, one tool call however many calls `fn` makes, and refuses a bare call (a code-mode agent has no
per-step tool). The fake agents play a task as one script when given code, and call by call when given tools.

## The run record

`<out>/runs/<run>.jsonl`, one entry per line, shaped as serve's journal entries (`{kind, at, run, data}`) so they can
move into a run's journal once serve writes computer steps itself:

| kind | data |
| --- | --- |
| `agentrun.bench.run` | the header: task (id, version, sha256, split, seed, nonce, params, instruction), arm, attempt, budget, what the agent was given (`agent`: its surface, exec allow or deny, the groups it may use, and on serve its agent id; `given`: sha256s), the computer's identity and its whole hello |
| `agentrun.computer.step` | one protocol call: `n`, phase (precondition, setup, agent, tool, frame, ping, check, observe, teardown, oracle), method, params without bytes (`{bytes, sha256}` in their place), timings, ok or error, routes and verified (ui.act), changed, expect, state before and after, stale, images (`got`, `pre`, `post`) by sha256, and on an agent step its `turn` and `tool`. Phase `tool` is a tool call that made no computer call |
| `agentrun.bench.checks` | stage 1: each check's status, what it read, and why it failed |
| `agentrun.bench.grade` | stage 2's verdict and the judge's id, or its error |
| `agentrun.bench.verdict` | the result line (below) |
| `agentrun.bench.cleanup` | a teardown or release that failed after the verdict |

Images are kept once under `<out>/blobs/<sha256>`. Beside the runs: `bench.json` (the bench run's arms in their order,
seeds, tasks, judge and re-runs), `results.jsonl` (one line per attempt: platform, exec, outcome, scored, rerun, stage 1,
the grade, steps, tool calls, exec calls, cost, wall, routes, stale, no-op acts, verified steps), `human-queue.jsonl`,
and the person's `labels.jsonl`. One bench run per
folder: a run refuses a folder that already holds `results.jsonl`, so a report never pools two.

## The grader

Stage 1 is the checks. When they are sufficient they decide; the grader runs on failures (`--grade auto`, the default)
to name the failure's locus and catch a check's false negative, or on every run (`always`) to measure false positives.
When a task's checks are not sufficient, the grader decides a run whose checks pass. The grader never turns a failing
check into a pass: it reads the agent's own answer, which could talk it into one, while the checks read the computer.

Stage 2 is one grader, with the rules stated once in [templates/grader-prompt.md](templates/grader-prompt.md) and only
what is task-specific in the task's `rubric.md` ([template](templates/rubric.md)). It is given the instruction, the
rubric, each check's status and output, the end state's tree, the agent's last 30 steps, the last 3 distinct images (the
last the end state) and the agent's own end, and answers `{verdict, locus, decisive_step, checks_agree, rationale,
confidence}`. The locus is the earliest decisive error: `planning`, `grounding`, `verification`, `environment` or
`task`. `combine()` is the one place verdicts meet:

| checks | grader | final | queued for a person |
| --- | --- | --- | --- |
| sufficient pass | fail | pass | yes |
| fail, sufficient or not | pass or unknown | fail | yes |
| not sufficient pass | pass or fail | the grader's | no |
| not sufficient pass | unknown, or none ran | fail (unknown) or pass (none) | yes |

Where the checks are not sufficient, their pass only says nothing structural went wrong; it is no verdict on what they
can't see, so a grader fail there is the decision the task asked for, not a disagreement. A grader unsure of it answers
`unknown`, which goes to a person.

A person labels a queued run in `labels.jsonl` (`{run, verdict: pass|fail|infra, note}`), and the report applies it.
The judge is a seam (`Judge`); `messagesJudge` calls an Anthropic Messages endpoint and asks once more when the answer
isn't the JSON, then says unknown.

Setup and oracle calls to `wasm.run` require a completed receipt for the uploaded bytes. A lost
reply, a reported rejection or an invalid completion leaves execution unconfirmed. The bench refuses that attempt without
scoring or automatically repeating it. Only agent calls count toward `exec_calls`.

## The report

`computer-bench report <out>` writes `report.md` and `report.json`. Arms are in bench.json's order (the arms file's): the
first is the baseline every other is compared against, in every table.

An arm has one summary, stated for the whole run and for each platform (the tasks' os and kind: android phone, linux
desktop, macos desktop): passed / scored, success with a 95% interval clustered by task (the task is the unit; never
narrower than Wilson's at the task count), the paired difference against the first arm over the task × seed pairs both
arms scored, tasks passed on every seed (pass^k), median computer steps, median model turns, median wall seconds, $ per
pass, budget stops, infra re-runs and final, refusals, the queue, the route mix (semantic, page, background,
foreground, raw input, error), stale steps per run, no-op acts and verified steps, the passes that ran a program
(exec.run, wasm.run, a process, a shell tool, counted once it started: a command its timeout cut or a shell call that failed ran
one, a call refused or stopped before it started did not), and the failure loci.

For a reader first, one table per platform, a row per arm, then that platform's tasks (exec allow or deny, passed /
scored per arm). Then "How we measured", a paragraph made from the run: how many tasks on which platforms, the seeds,
the grader, what counts as infra and how often it is re-run, and which tasks deny exec. Then the same table over every
arm, the route mix, the passes that ran a program, the failure loci, and what was out of budget, not scored or queued.

## Suites

| suite | tasks | what |
| --- | --- | --- |
| [fake](suites/fake) | 6 | the fake world's: what the tests run |
| [ui-fixture](suites/ui-fixture) | 4 | the protocol's ui fixture app (`ai.agentrun.uifixture`; its canvas counts the clicks that reach it), run by its fake ui driver (`@parcha/agentrun-computer/fake-ui-driver`) in the tests, and by a real driver wherever the fixture app is installed |
| [mac-dev](suites/mac-dev/README.md) | 20 (10 dev, 10 held out) | Notes, Calendar, Finder, Safari, TextEdit, System Settings, Reminders on macOS 26; four tasks cross two apps |
| [android-dev](suites/android-dev/README.md) | 37 (18 dev, 19 held out) | Settings, Clock, Contacts, Files, Chrome, two cross-app tasks, and two tasks through Chrome's share sheet, on an unrooted phone, checked through `settings get`, `content query` and the ui tree |
| [linux-desktop](suites/linux-desktop/README.md) | 10 (5 dev, 5 held out) | Mousepad, xfce4-terminal, Thunar, Firefox, and two tasks across two apps, on a Linux desktop, with or without a window manager; all ten verified live on E2B Desktop for seeds 1-3, and the eight without Thunar on Agent37 |
| [macosworld](suites/macosworld/PORT.md) | 10 | ported from macOSWorld (CC BY-NC 4.0: by reference, none of its text) |
| [mobileworld](suites/mobileworld/PORT.md) | 6 | ported from MobileWorld (Apache-2.0): 6 of the 8 of its 201 that port faithfully to an unrooted phone (two have no oracle the cloud phone can confirm) |
| [osworld-pilot](suites/osworld-pilot/PORT.md) | 15 (all held out) | ported from OSWorld-Verified (Apache-2.0): 10 terminal tasks, a git push, 2 VS Code text tasks in Mousepad and 2 Chrome settings tasks in Firefox, on a Linux desktop (five more were dropped after a live verify, see PORT.md); its `arms.json` is the Sonnet 5.5 against GPT-6.1 Terra pilot on E2B; verify live decides its oracles |

Each suite's README says which tasks are proven only on the fake and which wait on a live run.

`scripts/port-osworld.mjs` ports OSWorld-Verified mechanically instead of by hand: from an OSWorld checkout and the
file cache's tree it writes one folder per task the bench desktop image can run (`task.json`, and `osworld.json`, the
task's own JSON with every download and gold pinned to a revision and a sha256), whose setup and check run OSWorld's own
SetupController, getters and metrics through osw (`image/osw/osw.py`), and a `PORT.md` that gives each refused task its
reason. `port-osworld.mjs sums` fetches the sha256 of each file the cache keeps outside LFS, checked against its git oid.

## Arms

`arms.json` is a list of `{id, harness, surface, model, effort?, options?}`, in the order the report compares them: the
first is the baseline. On serve, the arm is an agent definition: `harness` and `model` as they are, `effort` as its
`thinking` level, `computer: {kind, provider?, surface, exec?}` (`kind` from the task, `provider` from
`options.provider`, `surface` the arm's: "code", the harness's script tool alone; "tools", the per-step computer tools
alone; and `exec: false` for a task that denies exec), `tools: ["read", "write"]`, which the computer's file ops
(`computer.files`) need among the agent's tools (serve offers none of them without; the run's own `read` and `write`
come with them), and `options.definition` any other field of the definition as it is, its `tools` included. Its
`computer` may pin more (a provider, say) but never `kind`, `surface` or `exec`: the bench sets those. One agent per bench run, arm, kind and exec: its id is
`<bench>-<arm>-<kind>-<surface>[-ui]`, `-ui` where exec is denied.

```json
[
  { "id": "sonnet-5.5", "harness": "pi", "surface": "code", "model": "openrouter/anthropic/claude-sonnet-5.5",
    "options": { "provider": "<a provider GET /computers lists>" } },
  { "id": "gpt-6.1-terra", "harness": "pi", "surface": "code", "model": "openrouter/openai/gpt-6.1-terra",
    "options": { "provider": "<a provider GET /computers lists>" } }
]
```

## What serve needs

One concept, a held computer. `src/serve.ts` is written against these routes (`SERVE_CONTRACT`); `test/serve.test.mjs`
proves it on a fake serve that keeps them, and runs the preflight against this repository's serve, which finds nothing
missing.

1. `POST /agents/{agent_id}/runs` with `hold: true` (and `hold_minutes`, 1 to 120, default 30): the run claims its
   computer and waits, its agent not started, `computer.held.state` `waiting`; `POST /runs/{run_id}/start` starts the
   agent. Only for a sandbox, a desktop or a phone.
2. `POST /runs/{run_id}/computer/call` `{method, params}` answers the computer's answer verbatim, `{ok, value}` or
   `{ok: false, error}`, for any method of the computer protocol (others are 422): the bench's channel, for every group
   the computer has (exec on a phone included, which the agent is not given). The owner's token or session only; a run
   never holds that token, so no agent reaches its own computer this way.
3. After the agent ends the run keeps its computer (`held.state` `ended`) until `POST /runs/{run_id}/computer/release`
   (404 `not_found` once let go, a message other than "no route"), or until `hold_minutes` pass with no call. Released
   after the agent's end, the run ends as its agent did; released before the start, it ends cancelled.
4. The agent's steps come from `GET /runs/{run_id}/timeline`: each `tool_use` and its `tool_result` row (the tool's
   name, its input preview, success or failure), and on the tool_result row the computer calls the tool call made
   (`computer_calls`: method, `started_at`, ok, ms, the error's code, ui.act's steps with their routes and readbacks,
   its expect, and `words` where serve has it; `computer_calls_dropped` past serve's bound). A codemode script's own
   rows carry none: each computer call it makes is a nested call, with its own rows under the script's call
   (`parent_tool_use_id`, the same `conversation_id`), and those are the script's steps. A subagent's rows, in a
   conversation of their own, are not the agent's. Each computer call is a step; each tool call of the model's is a
   turn. No journal route.
5. `GET /runs/{run_id}` answers `computer {state, provider, why, held {state, minutes, until, why}}`, `cost {usd,
   so_far_usd}`, `result {final_answer}` once the run completed, and `error {code}`; a platform failure's code is one of
   `computer_unavailable`, `provider_error`, `model_unavailable`, `upstream_error`, `internal`, `runner_lost`. The
   answer the checks read is the Timeline's `final_answer` row, there once the agent ends, before the release.
6. Budgets: the money budget is the run's `max_cost_usd`. The step budget is computer calls: on every harness the bench
   counts the computer calls on the Timeline's tool rows and cancels the run past it, which lets the computer go, so the
   checks after a cancel find it gone. Labels are gone: the bench's agent ids say which bench run made them.
7. An agent's computer takes `surface` ("code" or "tools") and `exec: false` (no exec or processes group, no shell),
   which the bench sets from the arm and the task.

When serve lacks one, `--backend serve` stops before it claims any computer, with one error that names each route serve
lacks (a 404 "no route" or a 405), what its OpenAPI document leaves out (`RunCreate.hold`, `Run.computer.held`), and
the item above that asks for it. It asks once, of a run nobody has, so the asking claims nothing. A route that goes
missing later stops the bench at the first episode that needs it (a body field it keeps none of is a 422 "The body
keeps no field"), its computer released where serve can.

## Live runs

A run on vendor phones or with model spend is planned in this order: first `verify` (null and oracle, $0 of model) on a
Mac and a phone, which turns each suite README's "verify live" into proven or fixed; then the agent arms on
the dev split; then the held-out split once, for the numbers a report states.

## Tests

`pnpm test` runs `test/*.test.mjs` against `dist` at $0: the schema and every suite; the runner on the fake world
(passes and fails, the record, checks before release, infra re-runs, refusals, grants, the three budgets, images,
stale steps, null and oracle, parallel, both surfaces, exec deny); the grader with fake judges and a fake fetch; the
statistics, the report (arms in their order, the per-platform tables), labels, verify and the command line; the serve
backend on a fake serve (a script row of six computer calls, the budget in computer calls, surfaces and exec deny in
the agent's definition), and its preflight on this repository's serve;
and the runner on the protocol's own fake ui driver over its line stream (the fixture suite's verify, right and wrong
agents, each act's routes, verified count, states and window frames, a stale ref, and oracles that fail in words).
Those two need `@parcha/agentrun-serve` and `@parcha/agentrun-computer` built: they are dev dependencies, and the
package's source imports nothing from them.
