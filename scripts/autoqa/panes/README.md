# Pane autoqa

One harness for every pane kind: `codex`, `pi`, `claude` (Claude Code: harness `claude-agent`, pane `claude`) and `agy`. It makes an
agent for each kind, starts that kind's pane on a live server, and drives the scenarios through the kind's driver. Then it
walks the real CLI in tmux and cleans up everything it made, Archil sandboxes included. Each pane PR cites a run of it
against the integration deploy.

Status: proven live for `codex` and `pi` against an earlier pane server, whose sandboxes carry the `pane` labels. Against
the computers provider (#4520) it is tested at unit level only: the provider's label scheme, the match by run id and
the cancel-first cleanup, all against fakes, until a run against a provider deploy exists. `claude` and `agy` are
proven against the pane's terminal host (with its session events) and a fake CLI, not yet against a live server. Their
screen markers are calibrated on captures of Claude Code 2.1.286 and agy 1.5.14 in the pane (`test/fixtures/`).

```sh
node scripts/autoqa/panes/autoqa.mjs --base https://SERVER --token-env AGENTRUN_API_KEY \
  --kinds codex,pi,claude,agy --cli packages/agentrun/bin/agentrun.mjs \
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
| `kinds/pi.mjs` | pi's RPC (`pi --mode rpc` JSON lines on `/attach/pi`) |
| `kinds/codex.mjs` | Codex's app-server JSON-RPC on `/attach/codex` |
| `kinds/pty.mjs` | The terminal wire (PTY_WIRE 1: binary terminal bytes, JSON control `hello`/`ready`/`resize`/`ping`/`pong`/`exit`, and with `events: true` the session's `turn`/`model`/`tool` events) read through a headless xterm; the events give turns, first tokens, tools and aborts, the screen markers are the fallback |
| `kinds/claude.mjs`, `kinds/agy.mjs` | The two terminal kinds: pane, tools, screen markers, TUI keys |
| `lib/scenarios.mjs` | The scenarios, written once over the driver interface, and `LIMITS` |
| `lib/tui.mjs` | The real CLI in tmux: cold draw, prompt, Esc, resize, a second terminal, leave (the leave keys one at a time, none once the CLI has left), `--run`, park and wake |
| `lib/report.mjs` | TAP lines, report.json, summary.md |
| `lib/core.mjs` | Clocks, masking, the token read by name, the HTTP API and the attach socket |
| `lib/labels.mjs` | The computers provider's packed Archil labels (`packages/computer/src/hosted/values.ts`) read back |
| `archil.mjs` | Lists (and with `--delete` deletes) an agent's or run's Archil sandboxes under both namings |
| `GRADER.md` | The agentic grader's rubric for the screens, per kind |
| `test/drivers.test.mjs` | Driver unit tests: no server, no model |
| `test/pty-wire.live.mjs` | The pty driver against the real terminal host (`AUTOQA_PTY_HOST`) with the fake CLI |
| `test/fixtures/` | `fake-tui.mjs` (a CLI with Claude Code's screen shape), a recorded host transcript, and `*.screens.json`: the live Claude Code and agy screens in the pane, with that session's events |

## A kind's driver

A kind is a plain object. `pane` is the run's `pane` value. `attach` is the `/v2/runs/{id}/attach/{attach}` segment.
`harness` is the agent's harness, `word` is the CLI command (`agentrun <word>`), `model(o)` returns the model flag,
`tools` gives the tool names the model sees (a terminal kind's file tools are the session's files server's,
`agentrun_files`: Claude Code shows `mcp__agentrun_files__read`, agy `McpAgentrunFilesRead`), `journal` the names the
server journals a kind's sandbox calls under, or the reason it journals none (a terminal pane's sandbox calls are its
CLI's own: only the agentrun server's, such as `agentrun.web_fetch`, reach the run's journal), and `tui` holds the CLI's screen markers and leave keys. `caps` lists what
the harness can drive (true, or the reason it can't). `open(client, runId, {hello, log})` returns a session with:

| Method | pi | codex | claude / agy |
|---|---|---|---|
| `prompt(text, {expect})` gives `{ttftMs, firstTextMs, turnMs, tools[], text, aborted, end}` | RPC events | turn and item notifications (tool times are the server's `startedAtMs`/`completedAtMs`) | the session's events (time to first token: the model's `first` less the send; tool times the runner's; the turn ends at `idle`), the screen for the answer's text and as the fallback |
| `abort()` | `abort` | `turn/interrupt` | Esc (acknowledged by a model end `stopped`) |
| `shell(cmd)` (a person's `!`) | `bash` RPC | n/a | `!` mode, run in the sandbox (journaled `Bash` on claude, `shell` on agy); its output is only the lines between two sentinels the shell prints, never the echoed command |
| `conversation()`, `newConversation()` | `get_state`, `new_session` | thread id, `thread/start` | the host's `ready.pty` |
| join and reattach | a second socket | a second socket | `hello {pty: "last"}` |
| `ping()`, `echo()`, `text()` | n/a | n/a | wire round trip, key-to-frame, the screen |

A check a kind can't do is a SKIP that gives the reason, never a FAIL. A server that refuses the kind is one SKIP for
the whole kind, with the server's reason:

- 422 on the field `pane`, reason `not_an_option`: the CLI is unknown there, the pane is held, or the agent's computer
  isn't a sandbox.
- 422 on `pane`, reason `not_allowed`: the server's pane flag is off.
- 409 "... is not offered": the server doesn't offer the harness or the pane.

On a terminal kind whose markers are `calibrated: false`, every check read from the screen is a warn.

## Flags

- `--base URL`. The token comes from `--token-env VAR`, or from `--token-file FILE` with `--token-var NAME` (default
  `AGENTRUN_TOKEN`). It is read by name and never printed.
- `--kinds codex,pi,claude,agy`, `--only s1,s2`, `--skip s`, `--reps 3`. Scenarios: start, join, reattach, prompt,
  tools, stream, bigOutput, abort, webFetch, webSearch, paneTools, sessions, agentMcp, idle, stop, tui.
- `--idle-wait-s S`: runs the idle scenario. Every session is closed, and the pane must park and let its claim go within
  S seconds. With an Archil key, the run's sandbox must then be gone: a FAIL on the computers provider, which releases
  an idle pane's sandbox, and a WARN on an earlier pane server, which pauses it. Without the flag the scenario is a SKIP.
- `--computers JSON`, the agents' `computers` list (default `[{"kind":"sandbox","provider":"e2b"}]`), and
  `--repo owner/name`.
- `--max-cost-usd 2` (per run).
- `--codex-model`, `--pi-model`, `--claude-model`, `--agy-model`.
- `--mcp-url URL --mcp-name PREFIX` (the agent MCP scenario) and `--expect-web-search`. The server is saved as
  `PREFIX-<tag>` (default prefix `qamcp`), so two runs never share one. A server that already has the name is never
  overwritten: the scenario fails `agent_mcp/server_name_free` and saves nothing. Cleanup deletes only the name the run
  saved.
- `--cli PATH` (the `agentrun` CLI under test; without it the TUI walk is a SKIP; a relative path is resolved against
  the harness's cwd before the launcher changes directory), `--no-tui`, `--node PATH`,
  `--tmux-prefix P`, `--park-run KIND:RUN` (repeatable).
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

Env: `AUTOQA_XTERM` (where `@xterm/headless` is, if the package can't resolve it), `AUTOQA_ARCHIL_SDK` (the same for
`disk`), and `AUTOQA_OUT` (where runs go; by default under the temp dir).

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
AUTOQA_XTERM=... node --test scripts/autoqa/panes/test/drivers.test.mjs
AUTOQA_PTY_HOST=packages/serve/dist/runner/pty-host.js AUTOQA_XTERM=... node scripts/autoqa/panes/test/pty-wire.live.mjs
```

`drivers.test.mjs` runs pi and Codex against scripted sockets, packs and unpacks Archil labels and matches provider
sandboxes by run id, and checks every kind's caps. It runs cleanup against a scripted API and clock: cancels come
before any delete, an unrecorded run is found and cancelled, the server-cleanup wait counts from the last cancel, and
what it can't remove (a 500, a step that throws) is a failed check each. Against a scripted API and session it runs
the agent MCP scenario (a name of the run's own, never an existing server's), the web_fetch cases on a terminal kind
(judged by the journal's result, a SKIP without one) and the tools scenario (an answer without the file's token
fails, the edited file read back apart). It runs the TUI launcher with a relative `--cli` from another directory, and
reads a `!` line's output between its sentinels, never the echoed command. It
also maps the pane refusals to SKIPs, and holds the pi driver to the commands a pi pane's front takes from its client. It reads Claude Code's and agy's live screens (`test/fixtures/*.screens.json`)
by their markers and their sessions' events as turns, and drives a pty session from scripted events with a text
stand-in for the terminal. It runs the pty driver against a real headless terminal twice: once on a recorded host
transcript and once on the fake CLI over pipes. Those two skip without `@xterm/headless`, which is the case in CI for
now (the repo doesn't depend on it yet); every other test runs there. `test:release` globs `scripts/*.test.mjs` only,
so it names this file.

`pty-wire.live.mjs` runs the driver against the real terminal host and the fake CLI, and asks the host for its session
events when `pty-events.js` sits beside `pty-host.js`.
