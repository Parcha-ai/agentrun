# Pane autoqa

The harness creates an agent, starts a Codex pane on a live server, and exercises the app-server protocol.
It then runs the real CLI in tmux and cleans up the resources it created, including Archil sandboxes.
Each pane PR cites a run against the integration deploy.

The Codex checks have run live on an earlier pane server whose sandboxes carry the `pane` labels. Unit tests cover the
computers provider's label scheme, matching by run id and cancel-first cleanup. These still need a live provider run.

```sh
node scripts/autoqa/panes/autoqa.mjs --base https://SERVER --token-env AGENTRUN_API_KEY \
  --kinds codex --cli packages/agentrun/bin/agentrun.mjs \
  --archil-key-env ARCHIL_API_KEY --archil-server SERVER_LABEL
```

Output: TAP on stdout. `OUT/report.json` (checks, timings, created ids, cleanup), `OUT/summary.md` (a table per kind,
failures, skips, p50/p95), `OUT/screens/*.txt` for the grader (GRADER.md), and `OUT/transcripts/<kind>.jsonl` with
`--record`. It exits 1 on any failed check. Warns (TAP `# TODO warn:`) and skips (`# SKIP reason`) never fail a run.

## Layout

| Path | What |
|---|---|
| `autoqa.mjs` | The entry: flags, the per-kind loop over the plan, the TUI walk, cleanup and the Archil check |
| `kinds/index.mjs` | `KINDS` and `can(kind, cap)` (true, or the reason a check is a SKIP) |
| `kinds/codex.mjs` | Codex's app-server JSON-RPC on `/attach/codex` |
| `lib/scenarios.mjs` | The scenarios, written once over the driver interface, and `LIMITS` |
| `lib/tui.mjs` | The real CLI in tmux: cold draw, prompt, Esc, resize, a second terminal, leave (the leave keys one at a time, none once the CLI has left), `--run`, park and wake |
| `lib/report.mjs` | TAP lines, report.json, summary.md |
| `lib/core.mjs` | Clocks, masking, the token read by name, the HTTP API and the attach socket |
| `lib/labels.mjs` | The computers provider's packed Archil labels (`packages/computer/src/hosted/values.ts`) read back |
| `archil.mjs` | Lists (and with `--delete` deletes) an agent's or run's Archil sandboxes under both namings |
| `GRADER.md` | The agentic grader's rubric for the screens, per kind |
| `test/drivers.test.mjs` | Driver unit tests: no server, no model |

## A kind's driver

A kind is a plain object. `pane` is the run's `pane` value. `attach` is the `/v2/runs/{id}/attach/{attach}` segment.
`harness` is the agent's harness, `word` is the CLI command (`agentrun codex`) and `model(o)` reads the model flag.
`tools` gives the tool names the model sees. `tui` holds the CLI's screen markers and leave keys. `caps` lists what
the harness can drive (true, or the reason it can't). `open(client, runId, {log})` returns a session.

| Method | Codex app-server |
|---|---|
| `prompt(text)` | Read turn and item notifications. Tool times use the server's `startedAtMs` and `completedAtMs`. |
| `abort()` | Send `turn/interrupt`. |
| `conversation()`, `newConversation()` | Return the thread id or start a new thread with `thread/start`. |
| `conversations()`, `resume(id)` | List threads and resume the original thread on a second socket. |

A check a kind can't do is a SKIP that gives the reason, never a FAIL. A server that refuses the kind is one SKIP for
the whole kind, with the server's reason:

- 422 on the field `pane`, reason `not_an_option`: the CLI is unknown there, the pane is held, or the agent's computer
  isn't a sandbox.
- 422 on `pane`, reason `not_allowed`: the server's pane flag is off.
- 409 "... is not offered": the server doesn't offer the harness or the pane.

## Flags

- `--base URL`. The token comes from `--token-env VAR`, or from `--token-file FILE` with `--token-var NAME` (default
  `AGENTRUN_TOKEN`). It is read by name and never printed.
- `--kinds codex` selects the only supported pane kind and is the default. Use `--only s1,s2`, `--skip s` and `--reps 3`
  to choose and repeat scenarios (start, join, reattach, prompt, tools, stream, bigOutput, abort, webFetch, webSearch,
  paneTools, sessions, agentMcp, idle, stop, tui).
- `--idle-wait-s S`: runs the idle scenario. Every session is closed, and the pane must park and let its claim go within
  S seconds. With an Archil key, the run's sandbox must then be gone: a FAIL on the computers provider, which releases
  an idle pane's sandbox, and a WARN on an earlier pane server, which pauses it. Without the flag the scenario is a SKIP.
- `--computer JSON` (default `{"kind":"sandbox","provider":"e2b"}`) and `--repo owner/name`.
- `--max-cost-usd 2` (per run).
- `--codex-model MODEL`.
- `--mcp-url URL --mcp-name PREFIX` (the agent MCP scenario) and `--expect-web-search`. The server is saved as
  `PREFIX-<tag>` (default prefix `qamcp`), so two runs never share one. A server that already has the name is never
  overwritten: the scenario fails `agent_mcp/server_name_free` and saves nothing. Cleanup deletes only the name the run
  saved.
- `--cli PATH` (the `agentrun` CLI under test; without it the TUI walk is a SKIP; a relative path is resolved against
  the harness's cwd before the launcher changes directory), `--no-tui`, `--node PATH`,
  `--tmux-prefix P`, `--park-run codex:RUN` (repeatable).
- `--record` writes the wire transcripts. `--keep` skips cleanup. `--limits JSON` overrides `LIMITS`.
  `--out DIR`, `--tag T`, `--ledger FILE` (every created id is appended to the ledger before anything is deleted).
- Archil:
  - `--archil-key-env VAR`: the key, already in this env. This is the normal path.
  - `--archil-exec CMD`: for an operator only. CMD is a wrapper of the operator's own that gets the key from their own
    secret store and runs its arguments with `ARCHIL_API_KEY` in the child's env. The harness never fetches a key and
    never sees this one.
  - `--archil-scheme pane|provider|both` (default `both`: the run reports which scheme it found, as
    `report.json` `archil.scheme_detected`).
  - `--archil-server LABEL` (an earlier pane server's `agentrun.server` label).
  - `--janitor auto|provider|pane`.
  - `--janitor-wait-s 60`: how long after the last cancel was answered the server has to remove the runs' sandboxes.

Set `AUTOQA_ARCHIL_SDK` to the path to `disk` if the package can't resolve it. `AUTOQA_OUT` sets the output directory
(default under the temp directory).

## Cleanup, and the server's own

The harness cancels every run first (`POST /runs/{id}/cancel`, or `/stop` on a server without cancel). That includes
runs of its agents that it didn't record, such as a CLI's own start; it finds those by agent. An agent's DELETE is
refused (409 `run_not_final`) while any of its runs is live, and on the computers provider the cancel is what releases
a run's sandbox. Then it reads each run's cost, archives each agent, deletes its Archil disk (412 is retried while a
claim lets go) and deletes the agent. A 409 that names a run nobody recorded gets that run recorded, cancelled and the
delete retried. Last, it deletes the MCP servers it made (lib/cleanup.mjs).

What it can't remove is a failed check each: a delete answered with an error (`cleanup/agent_deleted`,
`cleanup/archil_disk_deleted`, `cleanup/mcp_server_deleted`), a cancel with no answer or a 5xx
(`cleanup/run_cancelled`), and a step that threw, after which the rest still runs. A cleanup that throws outright is
`cleanup/crashed`. So a run that leaves anything behind exits 1. With nothing left, it is one pass, `cleanup/removed`.

Then it checks the server's own cleanup. It lists the runs' sandboxes under both namings until none is left or
`--janitor-wait-s` has passed since the last cancel was answered:

- `pane`: an earlier pane server's own sandboxes, labels `agentrun.agent=<id>` and `agentrun.server=<label>`.
- `provider`: the computers provider's sandboxes. These are named `computer-*` and their labels are packed. A pane's
  sandbox holds `agentrun.run` and `agentrun.epoch`, and the harness matches it by the run ids it made. There is no
  server label to match on, so a run id is the only selector. An agent's own persistent computer also carries
  `agentrun.owner=agent:<id>`, and is matched by agent.

A sandbox still there is `archil/server_cleaned_up`. It is a FAIL once the provider releases them
(`--janitor provider`, or `auto` when a provider sandbox is found) and a WARN on an earlier pane server, which never
deleted them. The provider's janitor is only a backstop, so the check doesn't wait for it. The harness then records each
id in the ledger, stops and deletes it, and lists again (`archil/sweep_deleted`).

Without a key, the sandboxes can't be listed, so the whole check is one WARN. `report.json` `archil_unchecked` then
names the agents and runs, and the label selectors to find their sandboxes under each scheme, so someone with a key can
clear them with `archil.mjs --delete`.

## Tests

```sh
node --test scripts/autoqa/panes/test/drivers.test.mjs
```

`drivers.test.mjs` runs Codex against a scripted socket, checks unsupported pane selections, packs and unpacks Archil
labels and matches provider sandboxes by run id. Cleanup runs against a scripted API and clock. Cancels come
before any delete, an unrecorded run is found and cancelled, the server-cleanup wait counts from the last cancel, and
what it can't remove (a 500, a step that throws) is a failed check each. Against a scripted API and session it runs
the agent MCP scenario (a name of the run's own), web_fetch cases (tool results and timeline counts), web_search
booking and file edits (the answers must include the file's token). It runs the TUI launcher with a relative `--cli`
from another directory, checks the leave keys and the first client's context and maps pane refusals to SKIPs. The
`test:release` script includes the driver suite.
