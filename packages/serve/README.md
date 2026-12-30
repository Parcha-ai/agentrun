# @parcha/agentrun-serve

The AgentRun server: the process you deploy to run AgentRun, the open-source platform that supercharges your agents. `agentrun-serve` serves the `/v2` API (`agentrun.v2/0`) and the console over one store (SQLite in its data
directory, or Postgres): many agents, each with revisions written once (an agentic prompt, or an agentrun-dsl
workflow), and every run pinned to the revision it ran. Runners claim runs from that store and run them; by default one
runner starts beside the server. The capabilities document (`GET /v2/capabilities`) says what this server offers.

`npx @parcha/agentrun` starts it, with its console, on your machine; the container image runs it on a server (below).

Already use Claude Code or Codex? Choose **Connect agent** in the console and select your coding agent from the
dropdown. Its skill asks whether to connect for future jobs, import past history, or both, then confirms the source
project and machine. No destination model key is needed for this connection: a live agent uses its existing native
sign-in and configuration. Turn **Self-improving** On separately to give later runs your owner-written
corrections. Eligible server-run and SDK agents can also compile checked workflows; CLI capture has no workflow
bridge. Imported history stays historical and does not automatically train the agent.

New source connections also keep their setup in sync by default. A supported complete setup can **Move to AgentRun**
from the same agent page, retaining its identity and history. Destination accounts and unsupported tools/settings
appear as prerequisites. See [source sync and Move](../../docs/source-sync.md) for scope, project continuity,
conflicts and current compatibility; `--no-sync` opts out when connecting.

For a source on a different laptop, VM or container, choose **Connection setup → Another machine** and use the
matching [Python source connector](../../connector/README.md). Remote execution currently needs the server and
connector from the same reviewed development checkout; the published observation-only CLI does not include it.
The source worker must stay online. See [Native agents](../../docs/native-agents.md) for setup, history scopes and
runtime limits. Connected agents use ordinary agent revisions; each connection declares whether it can launch runs
and execute checked workflows. The console shows server-run and source-connected agents in one inventory, with their
actual connection and activity state. A CLI capture profile linked to a source appears with that source; an unlinked
profile remains visible. A source session is not itself a recorded run. Managed adapter isolation is unchanged.

`GET /v2/observations` also reports `learning` for each observed session: `on`, `off`, `setup_required`,
`unknown` or `unsupported`, with a reason and verified profile IDs when available. Polling sources advertise
support through `cli_learning.session_association` in `/api/v2/control/connectors/capabilities`. A source may
attach `metadata.cli_learning` after matching the exact canonical project, runtime and server origin to an
existing private CLI learning connection. Its proof binds the connector, selected source, observed session,
runtime, connection, readiness, native-session hash and sequence using that connection's scoped credential.
The receiver stores verified identifiers, never the credential or proof, and returns no source paths or native
session hashes. On requires configured hooks and an accepted hook window for that exact native session;
configuration alone is `unknown` with `awaiting_activation`. Agent and server learning settings are read live.
Missing support, invalid proofs or revoked credentials do not interrupt activity or usage reporting. Delegated
subagents report `unsupported`. Observing a session never enrolls its project or changes its learning setting.

## Quick start (no key, no network)

Node 24.22.3 or later. In a checkout of this repository:

```sh
pnpm install --frozen-lockfile && pnpm run build
cat > faux.mjs <<'JS'
export default (context, faux) => faux.message("The answer is 42.");
JS
node packages/serve/dist/cli.js --faux faux.mjs
```

Installed, `agentrun-serve` is a launcher that needs a POSIX `sh` with a builtin `printf` (Linux, macOS; not Windows). It hands the server its keys and token over a pipe, so none is in any process's environment, the run's processes included. Started as `node dist/cli.js`, as above, the server reads them from its own environment. `GET /v2/capabilities`' `secrets` says how they are held, and what that does not cover. Started with `npx @parcha/agentrun`, your shell and npm keep the keys you exported in their environment, as they always do; the server itself, and its runs, hold none. For the strictest custody, start this launcher directly, with each key set for that one command and not exported: once the launcher has handed a key to the server, no process holds it in its environment. The launcher takes keys from its environment only, not from a file or standard input.

It prints where it listens and, at the start that made it, the token:

```
Starting http://127.0.0.1:7340/ (warming: health says so and the API answers 503 until the server is ready)
agentrun-serve on http://127.0.0.1:7340/v2 (agent store in ~/.local/share/agentrun/agents)
AGENTRUN_BASE_URL=http://127.0.0.1:7340/v2
AGENTRUN_API_KEY=ar_local_...
Open http://127.0.0.1:7340/
Boxes: docker (on by default; set AGENTRUN_BOXES to change).
Set your password: http://127.0.0.1:7340/setup (the first visit sets it)
```

The `Starting` line comes as soon as the port is bound, before the server loads the rest of itself; the lines after it
come once it is ready, and `Open ` still means ready. In between, `GET /v2/health` answers `503` with `status: "warming"`,
the API answers `503 unavailable` (retryable, with a `Retry-After`), and a browser gets a page that reloads itself. On a
cold, slow disk, loading the server's modules holds the process for most of that time: a request sent then is answered
once they have loaded. A port already taken at the start is left to the start's own listen, which waits for a server it
replaces, as it always has, and prints no `Starting` line.

A Docker box's image is built on its first run, which shows that on its timeline. `npx @parcha/agentrun` prints the
`Boxes:` line on stderr, after its own line on stdout. On a machine where Docker is not running, the `Boxes:` line says so instead (`Boxes: none, so a new agent must name its
place: a box, or the runner. Docker isn't running on this machine (no docker command on PATH): install or start Docker,
then restart AgentRun.`; in Mode 2, where the runner's shell is Archil's serverless exec, `Boxes: none, so new agents run on
the runner.` and Docker's reason); see [Sandbox](#sandbox).

`Open` is [the console](#the-console), which takes [your password](#your-password). For a client, export the two lines before
it, then make an agent, start a run, and read its timeline until a page says `final`:

```sh
H="authorization: Bearer $AGENTRUN_API_KEY"
curl -s "$AGENTRUN_BASE_URL/agents" -H "$H" -H 'content-type: application/json' \
  -d '{"definition":{"id":"calc","name":"Calc","instructions":"Answer the question."}}'
run=$(curl -s "$AGENTRUN_BASE_URL/agents/calc/runs" -H "$H" -H 'content-type: application/json' \
  -d '{"input":{"content":"What is six times seven?"}}' | node -p 'JSON.parse(require("fs").readFileSync(0)).run_id')
curl -s "$AGENTRUN_BASE_URL/runs/$run/timeline?wait_ms=5000" -H "$H"
curl -s "$AGENTRUN_BASE_URL/runs/$run" -H "$H"
curl -s "$AGENTRUN_BASE_URL/runs" -H "$H"
```

An edit is a new revision: `PUT $AGENTRUN_BASE_URL/agents/calc/definition` with
`{"definition":{"instructions":"Answer in one word."}}` makes revision 2 current, and the next run runs it.

| Flag | Default | What |
| --- | --- | --- |
| `--data DIR` | `~/.local/share/agentrun/agents` | The agent store (`DIR/store.sqlite`) and its runs (`DIR/disk/agents/<agent>/runs/<id>/`). The token is `DIR/.token`, mode 0600, made once and kept, unless `AGENTRUN_TOKEN` gives it: then a `DIR/.token` from an earlier start is removed. |
| `--listen ADDR` | `127.0.0.1` | The address to listen on. On any other, every `Host` name is served and the token is the only lock: put TLS in front of it. |
| `--port N` | the first free port from `7340` | The port. `0` is any free port. |
| `--open` | off | Open the console in this machine's browser once the server listens; not in CI, nor on Linux with no display. While the server has no owner it opens the setup page instead, with the setup code filled in when setup takes one. |
| `--faux MODULE` | none | Answer every model request from the module's default export (below). |
| `--faux-browser MODULE` | none | With `--faux` only: the `browser` tool's provider and driver from the module's default export, a fake browser with no vendor and no key ([below](#the-faux-model)). The console's real-browser tests run on it. |
| `--faux-jev MODULE` | none | With `--faux` only: the fetch Jev sends through, from the module's default export (a fake TypeSafe API such as `test/fixtures/faux-jev.mjs`), for a workflow's judge, pick, sift, route and ask nodes and a saved TypeSafe key's check, so none reaches the network. The nodes still need `TYPESAFE_API_KEY` set; it goes to the fake alone. The console's end-to-end tests start their servers with it. |
| `--faux-parallel MODULE` | none | With `--faux` only: the fetch Parallel's decisions and web tools send through, from the module's default export (a fake Parallel API such as `test/fixtures/faux-parallel.mjs`), so none reaches Parallel. `PARALLEL_API_KEY` still has to be set; it goes to the fake alone. |
| `--faux-openrouter MODULE` | none | With `--faux` only: the fetch OpenRouter's decision models send through, from the module's default export, so none reaches OpenRouter, including its model catalog read and an apply's price check. `MODULE` is a file path, like every `--faux*` module; for the packaged fake, pass a file containing `export { default } from "@parcha/agentrun-decisions/testing/faux-system-one";`. `OPENROUTER_API_KEY` still has to be set; it goes to the fake alone. |
| `--allow-host NAME` | none | Another `Host` name to accept on a loopback address, on any port. Repeat it. |
| `--max-runs N` | `AGENTRUN_MAX_RUNS`, else as many pi runs as fit | The most runs the runner beside the server holds at once ([capacity](#capacity-and-health)); a run past that waits `queued` until one ends. Capabilities report the same number (`limits.max_concurrent_runs`), capped by each harness's memory. |
| `--documents DIR` | `AGENTRUN_SERVE_DOCUMENTS` | A read-only directory of documents a workflow's `pdf_pages` calls read by file name, confined to it. |
| `--learning on\|off` | on (`AGENTRUN_SERVE_LEARNING`) | Whether runs [learn](#learning). On, a run of an agent whose definition says `learning: true` starts from what that agent learned and adds to it; off, no run does, whatever its agent says. Any other value refuses the start. Capabilities report it as `features.learning`. |
| `--drain-timeout D` | `30s` (the image: `6s`) | How long the runner beside the server lets each busy run finish its turn when the server stops (`8s`, `500ms`, `1m`): a turn that ends within it keeps its outcome, and its model request is never sent again. A run still busy at the bound is stopped where it can resume, and the next claim carries on from its journal (that turn's model request sent again). The stop says how long it waits and for how many runs. A runner of its own (`agentrun-serve runner`) takes `--drain-timeout` too, default `AGENTRUN_DRAIN_TIMEOUT`, else `6s`. |


`AGENTRUN_TOKEN`, when set, is the token (32 characters or more), and the server prints `$AGENTRUN_TOKEN` in its
place: a token from the environment stays out of the logs. `DIR/.token`'s token is printed only by the start that made
it; a later start prints `AGENTRUN_API_KEY=<in DIR/.token>`, to read it there. With `AGENTRUN_ACCOUNTS=0` the `Open`
link carries a launch code this start made at random (`?launch=<code>`), never the token. `AGENTRUN_PUBLIC_URL`, when set, is the
address people open (a container's published port, or a proxy's URL): the printed `Open` link and `AGENTRUN_BASE_URL`
use it, and on loopback its name is also an allowed `Host`. Started with `npx @parcha/agentrun`, or as its service, pass
`--public-url https://<name>/` instead; the launcher hands the server that address as `AGENTRUN_PUBLIC_URL`
([the launcher](../agentrun/README.md)). The server remembers the public address in its data directory (`DIR/.public-url`) once a start serves; a start
that fails remembers nothing. A start where it changed,
including set where there was none or unset where there was one, writes one warning line to the log
(`event=public_url_changed from=<old> to=<new>`). The owner signs in again at the new address, because the session
cookie belongs to the old host, and links in earlier webhook messages still name the old address. When the old name
still reaches this server and it has a new public address, a browser that opens the console at the old name gets a 308
redirect to the new address. The browser keeps the link's `#/runs/<id>` part across the redirect, and the redirect is
`no-store`, so a browser does not keep it if the address changes back. On a loopback listener, everything else under
the old name stays refused: the API and webhooks get a 403 `forbidden` that names the new address, and another browser
page gets a page that links to it. Every other name is refused as before. `AGENTRUN_FREE_MODEL_REQUESTS` (default 60) is the most requests on free models a run makes
([a limit on free requests](#a-limit-on-free-requests)).

`AGENTRUN_TOKENS`, when set, is a list of more tokens, each with an id: `id:secret` entries separated by commas or
whitespace (each secret follows the token's rules, and holds no comma). `AGENTRUN_TOKEN`'s token is the entry `default`;
set alone, the list takes `DIR/.token`'s place, and its first entry is the server's token. Any token on the list opens
every route the token opens (`/v2`, `/mcp`, the setup code's field), and each presented token is compared against every
entry in constant time. Each request line names the id of the token used (`token=<id>`), or `session=owner` or
`session=console` for the console's own requests, never a secret. The banner lists the ids when there is more than one.
An id or a secret given twice, or an entry that is not `id:secret`, stops the start. The list is a secret like the token:
the launcher hands it over its pipe, and no run's process or runner loop gets it. A rotation adds the new token, moves
callers, then removes the old one ([deploy/README.md](../../deploy/README.md#rotating-the-api-token)).

### Code nodes run in a WebAssembly engine

Each workflow `code` node gets a fresh QuickJS engine compiled to WebAssembly. A shared runner starts a separate
`agentrun-jail exec` child for each node. A private runner uses a worker thread unless it requires the jail too.
The engine receives no host function, module loader, file, network, environment, timer or output. The node's
state and context go in as one JSON string, its function runs with the same shadowed names the DSL's own executor gives
it, and its value comes back as one JSON string. A value JSON can't carry (a `BigInt`, a function) fails the node.

- Limits: 30 s of time (a loop is interrupted at its next instruction, and its worker killed a second later if needed), a
  256 MiB heap, the engine's largest stack, and 8 MiB of JSON in and out. A node over any of them fails its run as
  `code_node_failed`, in words that name the node and the limit; the next node starts in an engine of its own.
- The same on a replay: the engine's clock is fixed (`Date.now()` is 2000-01-01T00:00:00Z), and `Math.random` draws
  from the run, the node and its map item. The engine has the language's built-ins only (no `Intl`, `URL`,
  `TextEncoder` or `structuredClone`).
- What it cost: each node's run is on the run's graph (`GET /v2/runs/{id}/graph`) as an effect with `tool: "code"`,
  whose output says the engine, its start (`vm_ms`), its run (`run_ms`) and the bytes in and out. An engine starts in
  a few milliseconds.

### API keys for your apps

An app that calls this server does not need a token from the server's environment. The owner makes a key for it in the
console, under Settings → AgentRun API keys, or with `POST /v2/settings/api-keys` and `{"name": "billing app"}` from
their signed-in session:

- **Shown once.** The answer holds the key as `api_key` (`ar_key_` and 32 random bytes in base64url). No read shows it
  again. A lost key is revoked and replaced.
- **What it opens.** Everything a token opens on `/v2` and `/mcp`, sent as `Authorization: Bearer <key>`. A key is never
  the setup code: only a token the server was started with sets the first password.
- **What is kept.** A keyed hash of the key (HMAC-SHA-256 under a key derived from the seal key), never the key. A row
  written without the seal key opens nothing.
- **Who makes and revokes.** Both are secret writes: the owner's signed-in session alone. A token, or a key, gets
  `403 forbidden` with the console page in `details.console_url`, so a key that leaks cannot make another.
- **Listing and revoking.** `GET /v2/settings/api-keys` answers each key's `name`, `created_at` and `last_used_at`
  (written about once a minute). `DELETE /v2/settings/api-keys/{api_key_id}` revokes one, and the next request that
  carries it is `401`.
- **Limit.** A server keeps at most 50 keys; the next `POST` is `409 api_keys_full` until one is revoked.
- **One person's server.** A key is one more caller that starts runs, as a second token is. So a server with Claude
  Code's login on makes no key (`403 forbidden`, in words), and a server with a key refuses to turn that login on until
  the key is revoked. A server started with `--harness-sign-in` makes none, and a key made before opens nothing there.
  Such a key is still listed, so its owner can revoke it, and it still refuses the login. The list says why in
  `refused`.
- **In the log.** A request a key opened names it by id (`api_key=<id>`), never by value.

The server keeps no copy of a key, so it finds one in a text by its shape: `ar_key_` and 43 or more base64url
characters, a capital or a digit among them, are cut wherever a run's views, a shared transcript or a learned note
would show them, whatever stands before them. A key cut short, or split across lines, is not found, so keep keys out
of prompts and files a run reads all the same. A row under the keys' name in the store that is no key's (damaged, or
another version's) opens nothing and counts toward the limit. The list names it in `unreadable`, the console shows it
with a Remove button, the log says it at the start, and `DELETE` with its id removes it. An
[API-only](#api-only) server has no owner and serves none of these routes, so it takes no key at all: only the tokens
it was started with. Its capabilities say `features.api_keys.routes: false`.

## Sandbox in 60 seconds

An agent with a shell, in a Docker container of its own: on a machine with Docker, in a checkout built as above, with
a model key. Start the server; the Docker box is on by default wherever Docker answers:

```sh
export AGENT_MODEL=openrouter/anthropic/claude-sonnet-5.5 OPENROUTER_API_KEY=...
node packages/serve/dist/cli.js
```

Its log says `event=boxes available=docker`, and its banner's last line reads `Boxes: docker (on by default; set
AGENTRUN_BOXES to change). docker boxes reach only pypi.org, files.pythonhosted.org, registry.npmjs.org, registry.yarnpkg.com,
github.com, codeload.github.com, api.github.com, cache.agilebits.com, *.1password.com, *.1password.eu, and *.1password.ca.`
on Linux; elsewhere it says why the box has no
network ([Sandbox](#sandbox)). The first sandbox run builds [the box's image](#the-boxs-image) (python 3.12, git, curl, node, npm and rg,
about 300 MB, a minute or two, the build alone on the network), with a row on its timeline saying so; a later run finds
it built. In a second shell, export the two `AGENTRUN_` lines it printed (a later start prints
where the key is: `export AGENTRUN_API_KEY=$(cat ~/.local/share/agentrun/agents/.token)`). Then make a sandbox agent,
run it, watch it, and read the file it wrote:

```sh
H="authorization: Bearer $AGENTRUN_API_KEY"; J='content-type: application/json'
curl -s "$AGENTRUN_BASE_URL/agents" -H "$H" -H "$J" -d '{"definition":{"id":"boxed","name":"Boxed","instructions":"Do each step with bash.","place":{"mode":"sandbox","box":"docker"},"tools":["bash","write","read"]}}'
run=$(curl -s "$AGENTRUN_BASE_URL/agents/boxed/runs" -H "$H" -H "$J" -d '{"input":{"content":"Save what cat /etc/os-release prints in out.txt."}}' | node -p 'JSON.parse(require("fs").readFileSync(0)).run_id')
curl -sN "$AGENTRUN_BASE_URL/runs/$run/timeline" -H "$H" -H 'accept: text/event-stream' | grep -o '"summary":"[^"]*"'
curl -s "$AGENTRUN_BASE_URL/runs/$run/files" -H "$H"; curl -s "$AGENTRUN_BASE_URL/runs/$run/files/out.txt" -H "$H"
```

The `place` above is what a new agent gets anyway on a server with docker, so a definition that names only its name and
instructions lands in the box too, with `bash` as its one tool ([Place](#place)).

The timeline ends when the run does. `out.txt` names the image's Debian, whatever this machine runs, and it is in
the run's `work/`, the one directory the container binds. No key? Start the server with `--faux box.mjs`, a
[faux model](#the-faux-model) that makes one `bash` call and then answers, and run the same commands:

```sh
cat > box.mjs <<'JS'
export default (context, faux) => context.messages.some((m) => m.role === "toolResult") ? faux.message("Saved out.txt.")
  : faux.message(faux.toolCall("bash", { command: "cat /etc/os-release | tee out.txt" }), { stopReason: "toolUse" });
JS
node packages/serve/dist/cli.js --faux box.mjs
```

The box has python 3.12, git, curl, node, npm and rg. On Linux it reaches Python's and npm's package registries and
GitHub, and nothing else: `pip install` and `npm install` work in it. [The box's image](#the-boxs-image) says how to give
it more. The rest is under [Sandbox](#sandbox).

## Logs

stdout gets one line per event, `at=<time> event=<name> key=value ...` (a value with a space is quoted):

```
at=2026-10-25T21:04:05.120Z event=request method=POST path=/v2/agents/calc/runs status=202 ms=41
at=2026-10-25T21:04:05.121Z event=run_started run=01a1... agent=calc kind=agentic
at=2026-10-25T21:04:06.802Z event=run_ended run=01a1... agent=calc status=completed cost_usd=0.0012
at=2026-10-25T21:04:07.315Z event=run_ended run=01a2... agent=calc status=failed cost_usd=0 cause=model_error
at=2026-10-25T21:04:09.010Z event=auth_failed route=/v2/runs reason=wrong_token
```

A failed run's `run_ended` says why: `cause`, which part of the run failed (`model_error`, `harness_error`,
`harness_install`, `harness_signin`, `child_exit`, `refused`, `setup`, `protocol`, `platform`, `limit`,
`no_answer`, `model_not_answering`, `workflow_failed` or `internal`). The line never carries the failure's words: they are the run's, and can quote what it
was handed, so they stay on the run's `error.message`, served under the run's own redaction. A `run_failed` error with no
more specific `details.reason` carries the same class there.

A request whose client left before its answer began has `closed=client` in place of `status`, and `ms` is how long the
client waited.

A request's path has no query. `auth_failed` names the route and why (`no_credential`, `wrong_token`,
`wrong_launch_code`, `wrong_password`, `sign_in_table_full`), never the token given nor any part of it. `AGENTRUN_LOG=quiet` leaves out the request lines; the
run and `auth_failed` lines stay. A run whose process failed at its start says why in its `error.message`, in words.
One line at start, `event=boxes`, says which boxes this server has ([Sandbox](#sandbox)); quiet keeps it too.
`AGENTRUN_LOG=debug` keeps every line and also writes into a run's log one line per call an ACP agent announces, when
its recipe declares `announces`: `acp: the agent announced a call`, with the call's `toolCallId`, its `kind`, the tool
name the recipe's field holds when it names an AgentRun tool (at most 200 characters; `native` for any other call,
since a recipe's field may sit inside the call's input) and the AgentRun tool it named, never the call's input. A call
announced with no name (Cursor's) gets the line again when a later update names it.
`event=harness_offers why=start ms=<n>` says how long the server took to check what each harness offers (each CLI's
package and pins; [harnesses](#harnesses)), the bulk of its start; quiet keeps it too. It is made at the start only: a
PUT of `/settings/tools` and a save or delete of a tool key change no harness's offer, so they remake capabilities at
once without checking again (a key some harness reads would, with `why=key`).
`event=cost_heal read=<n> healed=<n> failed=<n>` says, once after the start, what the start's sweep did: the ended runs
whose stored cost was unknown that it read, those whose priced booking it wrote back, and those it could not read (each
heals on its next read). The rest stay unknown: a charge of no known cost, or a booking with no request to read. It
names no run, and a store with no such run says nothing; quiet keeps it too.

### Logs over OTLP

With an OTLP endpoint set (`OTEL_EXPORTER_OTLP_ENDPOINT`, or `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`), every one of these
lines, and every line of a runner's log, is also sent (a notice the server writes straight to stderr outside this
format, such as a start's notice or a fault's stack, is not) as an OpenTelemetry log record over OTLP/HTTP, to the logs endpoint
as given or to the endpoint's `/v1/logs`. This is a change for a server that sets the endpoint for its traces: its log
lines go to the same backend from this release on, and `OTEL_LOGS_EXPORTER=none` keeps them off while traces stay on.
`OTEL_SDK_DISABLED=true` turns both off. The records take the traces' headers (`OTEL_EXPORTER_OTLP_HEADERS`, with
`OTEL_EXPORTER_OTLP_LOGS_HEADERS` over them), resource (`OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`) and endpoint
rule ([Traces](#traces-opentelemetry)). A record is the line itself, its time the line's `at`, its event name the line's
`event`, and each of its fields an attribute under `agentrun.` (`agentrun.run`, `agentrun.status`); a line with a run
carries the run's trace id, so a backend shows a run's lines in its trace. A runner's line in words about a run (a lost
claim, an error while it held the run) carries `agentrun.run` and the run's trace id too. Its severity is INFO, WARN for a runner that
lost a claim or refuses to claim, and ERROR for a runner's error, whichever stream the line is on. A line that reports
trouble says its level in a `level` field, and its record is at that level when it is higher: `level=error` when an
operation of the server's own failed (a store or file read or write, a sweep or tick that threw, an undo) or a request
was answered 500, `level=warn` when one was retried later, degraded or dropped something (a setting refused or
unreadable, an outside service unavailable or refusing, messages dropped) or a request was answered 502, 503 or 504. A
run or request that fails for its own reasons (a run's error, a 4xx or 501, a refused credential) says no level and
stays INFO, as does a race the next read repairs. The runner's gauge
line (`runner_gauge`) is a record at INFO, one a minute per runner, and `AGENTRUN_LOG=quiet` leaves the request lines out
of the records as out of stdout. Before it is sent, a line is cut of every OTLP header value and of the runner's held secrets; a line
on stdout stays as written. Records are sent in the background, so no line waits on the collector; a server or runner
that stops waits at most 2 s to send what is left, and a process that exits at once (a fatal error) loses what it held.
A runner's close also waits up to 1.5 s for its stdout and stderr when they are pipes or terminals; bytes their reader
has not taken by then, or held when the reader went away, are said in one record at WARN (`agentrun-serve runner: up to
<n> bytes of stderr unwritten at the close are let go: ...`, or `about <n> bytes ... are lost: its reader went away ...`). With logs
off (or when no collector took its record within the bound: not sent in time, dropped by a full queue, or refused) that note is written once to the other stream instead, when that
stream is a file with nothing still being written, a pipe or a socket. When both hold bytes, the other is a terminal (a
write to a paused one waits) or a file with a write that has not returned, it is said nowhere: there is no channel left,
and the exit code is the same either way. A file's note is waited for at least 100 ms, past the bound if a record that
was not sent took the rest of it. The template eval's runner never writes it to stdout, which is the eval's report.
The first log line says that logs are on and where they go (`[otel] logs are on: records export to
https://collector.example:4318`, the origin alone). A collector that is down costs the dropped records and the same
lines as a trace export's (`[otel] a log export to ... failed at ...; its records were dropped: ...`, then at most one a
minute), and an endpoint the rule refuses leaves logs off with one line (`[otel] logs are off: ...`). Unset, nothing of
OpenTelemetry loads for them.

A second endpoint takes every record as well: set `AGENTRUN_OTLP_LOGS_ENDPOINT` to a collector of your own
(`http://collector.example:4318`; records go to its `/v1/logs`) and the records also go there, beside the backend the
`OTEL_EXPORTER_OTLP_*` variables or `SENTRY_DSN` name, which keeps its records, its headers and the traces. It turns
logs on by itself too, and `OTEL_LOGS_EXPORTER=none` and `OTEL_SDK_DISABLED=true` keep it off as well. It takes the
same endpoint rule and no header: no `OTEL_EXPORTER_OTLP_*HEADERS` value and no DSN key is sent to it. Because the
OpenTelemetry exporter sends `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_EXPORTER_OTLP_LOGS_HEADERS` from the process's
environment to every endpoint, the second endpoint is off while either is set, said once (`[otel] logs are off at
AGENTRUN_OTLP_LOGS_ENDPOINT: it takes no header, and ... is set`); a DSN's key is never in the environment, so
`SENTRY_DSN` and the second endpoint go together. Each endpoint says on its own that logs are on and where they go, and
a refused one names its variable when both are set. A run's environment never holds the variable, as it holds no
`OTEL_` or `SENTRY_` one.

## Traces (OpenTelemetry)

Set `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) and each run on a pi or CLI harness, each
workflow's run, backend SDK run and native job exports a GenAI trace over OTLP/HTTP to any backend that takes one, with the official OpenTelemetry SDK: an
`invoke_agent {agent name}` span per claim of the run, under it a `chat {model}` span per model request (provider, model,
`server.address` (the host the request goes to, OpenRouter's for a model reached through it; none where not known),
and tokens with the cache: `gen_ai.usage.input_tokens` includes the cache read and write, which are also given on their
own) and an `execute_tool {tool}` span per tool call. Every span says which agent ran and on what, as the
[GenAI semantic conventions][otel-agent-spans] name it:

| Attribute | Value |
| --- | --- |
| `gen_ai.agent.name` | The agent's name as you gave it (`billing-helper`). An agent with no name has none, never the harness in its place, and its span is `invoke_agent` alone. |
| `gen_ai.agent.id` | The agent's id, the one its API routes take. |
| `agentrun.caller` | Who the run was started for, as its launch keeps it ([Workspaces](#workspaces)): `token:<id>` for a server token, `token:<id>/<name>` for the person a backend names in `AgentRun-Caller` on one (`token:default/user:1234`), `key:<id>` for a key made in the console, `trigger:<id>` for a trigger's run. Ids alone, never a credential; it goes through the runner's redactor all the same. A run with no caller (one started before callers were kept, or by the server itself) has none. The conventions have no attribute for it. |
| `agentrun.harness` | The harness that ran it (`pi`, `claude-agent`, `codex`); `workflow` for a workflow's run; a backend SDK run's runtime (`claude-agent-sdk`, `codex-sdk`, `eve`, `external`, `claude-code-cli`, `codex-cli`) and a native job's (`claude-code`, `codex`), as the stats file them. The conventions have no attribute for it. |
| `gen_ai.conversation.id`, `agentrun.run.id`, `session.id` | The run's id. |
| `gen_ai.operation.name` | `invoke_agent`, `chat` or `execute_tool`. |

What a span stands for depends on what the server sees of the run:

- A workflow's run: a `chat` span per request its model nodes and `llm` call nodes send, on its tier's route, and an
  `execute_tool` span per call node (named by its tool) and per tool call its model nodes make. Its decisions are not
  `chat` spans: their providers price a decision per request, with no token counts.
- A backend SDK run (and a coding CLI's captured prompt): its backend sends its own model requests, which the server
  never sees, so the job is one `chat` span, named by the model its start named and carrying the usage its completion
  reports (and, as `gen_ai.response.model`, the model it says answered). A job its backend reports failed ends in
  error with `error.type=error_after`, one cancelled with `stopped`, and neither has token counts (a request that did
  not answer never has). Each call the backend reports is an `execute_tool` span, timed as the runner reads it, not as it ran. Each
  end-of-run ask the runner sends (its learning's compile) is a `chat` span of its own.
- A native job: its CLI sends its own requests, so each turn is one `chat` span, named by the model its connection
  asks for (none when the connection leaves the model to the CLI) and carrying the usage its CLI reports for the turn
  and, as `gen_ai.response.model`, the model it says answered. A turn its CLI failed ends in error with
  `error.type=error_after`, one its claim stopped with `stopped`, with no token counts. Each call its CLI reports is an
  `execute_tool` span.

An inline run (`POST /runs` with its definition) names its agent too, since it writes the agent's row first. The
agent's name and id are cut as any other name is (below), and a name written like a key (a GitHub token's shape, an
`sk-` key's) is `[redacted]` whatever the runner holds. A name the model wrote is never sent as written: a call the
harness refused (a tool the session does not have) is `execute_tool` with `error.type=tool_refused` and no tool name, a
model the run does not know is named by its route's model, and any other name is cut of every secret the runner holds
and at 64 characters. A run is one trace, sampled whole or not at
all (`OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`). A request billed to a plan, and every turn of a plan harness,
has `agentrun.billing=plan` and no token counts, and so does the run's `invoke_agent` span: a plan harness's from its
start, any other run's once a request a plan billed ends. No span holds content (a prompt, a message, a tool's arguments or
result) unless the runner opts in ([Content capture](#content-capture-opt-in), below). Reasoning tokens are
not on chat spans yet: the usage a run's requests are booked with does not count them apart. Nor is
`gen_ai.response.model`, but on a native job's turn and a backend SDK run's job, whose harness says which model
answered: the model asked for is `gen_ai.request.model`. The exporter takes the standard
`OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_EXPORTER_OTLP_TIMEOUT`, and the resource `OTEL_SERVICE_NAME` and
`OTEL_RESOURCE_ATTRIBUTES` (put `deployment.environment.name` there); `service.name` is `agentrun` unless set. Runs never
receive these settings: no `OTEL_*` variable reaches a run's harness, tools or computer, and a run in a process of its
own (under `agentrun-serve runner`) sends its trace to its runner, which exports it. The runner reads what that process
sends as untrusted: every string is cut as a name the model wrote, a provider or host that loses its shape is dropped,
and a request's or turn's end takes only a value the runner knows. Every OTLP header value of 8 characters or more is a
secret the server and the runner hold, under any name, an unknown one too, but the value of a `Content-Type`, `Accept`,
`Content-Encoding` or `User-Agent` header, and of a dataset or tenant header (`x-honeycomb-dataset`, `x-axiom-dataset`,
`x-scope-orgid`), which is only cut from the `[otel]` lines below. A value is held as written and decoded. What follows
its first word is held too when that word is a known auth scheme (`Bearer`, `Basic`, `Api-Key`, `Api-Token`, `Token`,
`sentry`, `Splunk`, `GenieKey`) or the header is named like a credential (`authorization`, `x-sentry-auth`,
`x-api-key`); any other header's value is held whole, never its tail alone. So are an OTLP endpoint's user, password
and any query parameter named like a credential, and, inside any header's value, the value of each `name=value` pair
named like a credential, read over the whole value as written, a URL's query and fragment included (a cookie's
`session=<token>`, `https://relay/v1?region=us;session=<token>`, `#access_token=<token>`). Such a pair's value is held
at every boundary: a key may hold a `&`, `;`, comma or space, raw or written `%26`, `%3B`, `%2C` or `%20`, and the
pairs around it may be joined by any other of them, so no one split finds it. So its value runs from the `=` to the
end of the header value, and each prefix of it that ends just before one of those separators is held, the whole rest
too, so `region=us%3Bapi_key=<key%20rest>%26theme=dark` holds `<key%20rest>` (all are held, since a redactor matches
each held value exactly and a longer reading never covers the key alone). Each prefix is held as written and decoded,
out of a matching pair of quotes (raw, `%22` or `%27`), and without a lone opening or closing quote when what is left
is 8 characters or more. A value whose part before its first `;` is empty, `token=;<key>` or `token=%3B<key>`, is held
after that `;` too, whole and as its first piece of 8 characters or more, but not when that is a pair named like no
credential (`token=;theme=dark`). The prefixes past a pair's first separator take 4,096 characters of one header value
at most, but the last such pair's whole rest. Past that budget a pair still holds its value as any reader that splits
pairs at some kinds of separator reads it (a raw `&` and a `%26` are two kinds, every whitespace one): up to the next
separator of each kind, until it has passed one of each kind of separator since the last `=` before its name, since a
reader that splits at any of those finds the pair (`; session=` by one that splits at `;` and one that splits at
spaces, `&flag;api_key=` by one that splits at `&`), and its whole rest when one of those kinds never comes again, as
a reader of that kind reads it to the end (`&token=<a>;<b>;secret=<c>`). So a key of any length is held alone, and
these take a fixed multiple of the header value's length at most, never its square. A prefix past the first that opens
or ends with a raw `&` or space is held only at 8 characters or more. Not covered: a `+` read as a space, spaces
around a pair's `=`, a URL inside a pair's value whose query holds `%3B` or `%26` (the key decoded is held, not as
written), and a raw comma inside a quoted value, which splits the variable itself (write it `%2C`).
`theme=dark` is not held, nor is a value of only `=`, `;`, `&`, quotes, commas or spaces, as written or decoded, so
`api_key=%2C` cuts no comma from the `[otel]` lines. Inside a URL that is a pair's value, a pair after a `?`, `#` or
`/` is read up to the next of those, a `;`, `&`, comma, space or `%2C`. Also held are the user, password and
credential-named query parameters of every URL in it, one inside another's query or path too, scheme-relative
(`//<key>@host`) or with its slashes escaped (`https:\/\/`). A URL's query, an endpoint's too, is read split at `&`
alone and again at `&` and `;`, so `?api_key=<key;rest>` holds the whole key and `?region=us;session=<token>` the
token; after the first query a header value's read takes, a later one is read while 4,096 characters of them in all
fit, and the pair read covers the rest. A URL in quotes ends at its
closing quote; one without at the next space or quote, and, when that is a quote, it is also read on to the next space,
since a password may hold a raw `'`. Inside it the user and password are read as RFC 3986 reads them, everything before
the last `@` of its authority, any `;`, `&`, `=`, `,` or `@` in a password included, and also, a user or password of
8 characters or more, before its first `@` and up to 14 more `@` (4,096 characters of those at most), each as written
and decoded. A URL only adds readings: the pair
read covers its text too. A header's, a parameter's or a pair's name is split into words at punctuation and at each
lower-to-upper case change, a word's trailing digits are dropped (`apiKey2` is `api` and `key`), and it is named like a
credential when a word is authorization, auth, key, apikey, token, secret, password, passwd, pwd, sig, signature,
credential, credentials, jwt or session; or ends in key, token, secret, password, passwd, pwd, auth, authorization,
sig, signature, credential, credentials, jwt or sessionid; or starts with token, secret, password, passwd or jwt and is
longer than its plural (`api_key`, `access_token`, `apiKey`, `token2`, `accesstoken`, `tokenvalue`, `passwordhash`,
`jsessionid`, `writekey` and `hmackey` are; `authority`, `keyspace`, `tokens`, `sessions` and `sessioncount` are not).
Commas split the header variables, so write a comma inside a value as `%2C`. The tracer's own `[otel]` lines, where an exporter's error may quote a header it sent or the URL it
posted to, are cut of every such value at any length, a short one too, and of what follows any header value's first
word, whatever the word and the header's name; values that overlap or touch in a line are cut as one `[redacted]`, as
every other redactor cuts them, so no character of any of them is left. A run's process can hold at most 512
model requests and 512 tool calls open in its runner's trace at once; one started past that has no span. No OpenTelemetry diag logger is set, since the
SDK's diag writes can quote a header value as sent, and a test fails if a source sets one or `OTEL_LOG_LEVEL`. Everywhere else, the runner's logs and what a run
writes, a held value is cut at 8 characters or more, a header value's as any other's, and a shorter header value is on
no held list: that floor is kept on purpose, since a needle of a few characters would cut ordinary text, turn a served
number such as `1` into `[redacted]`, or refuse a source capture of any project that holds it. Spans are sent in the background, so a run's end never waits on
the collector; a server or runner that stops waits at most 3 s to send what is left. At its start, a runner (the one
beside the server, or `agentrun-serve runner`) with tracing on says so once, and where its spans go:
`[otel] tracing is on: spans export to https://collector.example:4318`, the endpoint's origin alone (scheme, host and
port; never its user, password, path, query or fragment, nor a header). A collector that is down costs the dropped spans
and a line with the endpoint's origin and the time (`[otel] a trace export to ... failed at 2026-11-25T07:01:31.465Z; its spans were
dropped: Request timed out`), then at most one line a minute, said by the next failure once a minute has passed, that
counts the failures since the last line (`[otel] 25 more trace exports to ... failed since ..., the last at ...`); never
a line per span or per batch. Unset, or with `OTEL_SDK_DISABLED=true`, no OpenTelemetry code loads, nothing is sent and
nothing is said. The headers go to the endpoint, so it takes the rule of a URL a key goes to, over http or https: one
with a user, a password, a query or a fragment, or one that is not a URL, is refused, and tracing is off for it. The
server and its runs carry on, no OpenTelemetry code loads, nothing is sent, and the runner's start says why once, with
the variable and the origin alone: `[otel] tracing is off: OTEL_EXPORTER_OTLP_TRACES_ENDPOINT takes no user or
password, since the key goes to it: https://collector.example:4318` (or `takes no query or fragment: ...`, or `is not a
URL`). Put a credential in `OTEL_EXPORTER_OTLP_HEADERS` instead.

### Content capture (opt-in)

Content is off by default: no span holds a prompt, a message, or a tool's arguments or result. The runner puts it on
its traces only when its own environment opts in, as the [GenAI conventions][otel-content] describe:

- `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=SPAN_ONLY` (or `SPAN_AND_EVENT`, in any case), the conventions' own
  variable. When it is set it decides: `NO_CONTENT`, `EVENT_ONLY` or any other value keeps content off. No span event is
  ever made.
- When that one is unset, `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true`, the variable OpenTelemetry's GenAI
  instrumentations read.

Set it where the runner starts (the server, or `agentrun-serve runner`). Like every `OTEL_*` variable it never reaches
a run; a run in a process of its own is told by its runner, and posts its content to it. It covers a run on a pi or CLI
harness, whose trace is made from its session's events. On pi, the model's text is each turn's answer as pi keeps it
in its own record (read as the turn ends), so text pi's model says before a tool call in the same turn is not among
the output messages; a pi-native tool's result (the browser's, a subagent's) is kept as a host tool's is. Codex's own
built-in tools report no result text, so their spans carry none. A workflow's run, a backend SDK run and a native
job carry no content yet: their spans are as they are with capture off.

| Span | Attribute | Value |
| --- | --- | --- |
| `invoke_agent` | `gen_ai.system_instructions` | The session's system prompt, a text part per piece. |
| `invoke_agent` | `gen_ai.input.messages` | Each message the run's model was given in the claim (its input, a follow-up, a steer), role `user`, once its session placed it: one placed again under the same request id is one message. |
| `invoke_agent` | `gen_ai.output.messages` | Each message of the model's text in the claim, role `assistant`. |
| `execute_tool` | `gen_ai.tool.call.arguments` | The call's arguments, as JSON, with the text each fill, type, press or select action types into a page replaced by `[typed text, N chars]` (the action and its selector stay), a script that types into a page or sets a value (in any tool's arguments) by `[script with typed text, N chars]`, and arguments that never became whole JSON by `[unparsed arguments, N chars]`. A call the harness refused has none. |
| `execute_tool` | `gen_ai.tool.call.result` | Its result, for a call that succeeded: the conventions keep none for a failed one. |

A `chat` span holds none: a request's body is its harness's wire, which the runner passes on unread. Each value is the
conventions' JSON, sent as a string (the OpenTelemetry JS API holds no structured attribute value). Every string goes
through the run's redactor first, the one that cuts the run's secrets from its records, so a secret the runner holds is
`[redacted]`; then each attribute's whole value goes through it again, so a secret split across a value's strings or
across messages is cut too (the whole attribute is `[redacted]` where it cannot be cut in place). A secret it does not hold (one the model wrote, or one in a file a tool read) is sent as it is. Each
attribute is at most 16,384 bytes of UTF-8 (`CONTENT_MAX`): a message list keeps its newest 64 messages and cuts each
one's text to the same length until they fit, any other value is cut at its end, and a cut ends in `…[cut]`. Off, every
span is byte for byte what it was before the setting existed.

On, the content lives in your tracing backend, under its retention, and anyone who can read the project's traces
there can read every prompt, answer and tool result. In Sentry that is every member of the organization while its
Open Membership is on (Sentry's default: any member can join any team), else the members of the teams that own the
project, and always its owners and managers ([Sentry: membership][sentry-membership]). Turn it on only where that
backend may hold what your runs see.

[otel-agent-spans]: https://github.com/open-telemetry/semantic-conventions-genai/blob/d0e74ba6c48bcc4ded473b1828a8212f06b23753/docs/gen-ai/gen-ai-agent-spans.md#L213-L272
[otel-content]: https://github.com/open-telemetry/semantic-conventions-genai/blob/d0e74ba6c48bcc4ded473b1828a8212f06b23753/docs/gen-ai/gen-ai-spans.md#L531-L569
[sentry-membership]: https://docs.sentry.io/organization/membership/

### Sentry: `SENTRY_DSN`

`SENTRY_DSN` alone sends all three to one Sentry project: errors as issues, and the traces and log lines over OTLP.

- **Errors.** A fault the server did not answer on purpose becomes an issue: a request's or an MCP call's error that the
  log already prints with its stack (`agentrun-serve: Error: ...`) and answers with a 5xx. A store past its deadline is
  printed too, but its answer is `home_busy` (409, retryable), so it is no issue. So does a crash, meaning an error nothing handled in
  the runner process (its last resort) or in the server process. A crash's issue is fatal, and the exit waits for it at
  most 2 s; a Sentry that is down costs that wait, never the exit. A run's own failure, a 4xx, and every other answer
  given on purpose are no issue. An issue is tagged `service` (`OTEL_SERVICE_NAME`, else `agentrun`) and `where`
  (`request`, `mcp` or `crash`), with the request's `method`, `route` (its path, no query, a share's id in it as
  `<share>`, since a share's URL is its capability) and `request_id`, or the crash's `runner` or `process`.
- **Environment and release.** The environment is `SENTRY_ENVIRONMENT`, else the resource's
  `deployment.environment.name`, else `production`, Sentry's default. The release is `SENTRY_RELEASE`, else
  `agentrun@<version>`.
- **What is cut.** Before an issue leaves, every string in it is cut by the runner's redactor and of every OTLP
  credential, the DSN's key among them. A share's id (26 base32 letters) is cut to `<share>` there and in every log
  record, since a share's URL is its capability. The DSN's key is cut from the runner's logs and from what runs write,
  as an OTLP header value is. A stop waits up to 2 s for the issues of faults it met just before.
- **How it is sent.** The errors go through `@sentry/core` alone, with no integration: no global handler (the server's
  crash handler is added only with a DSN), no instrumentation and no OpenTelemetry provider of its own.
- **Traces and logs.** With no OTLP endpoint of its own (`OTEL_EXPORTER_OTLP_ENDPOINT`, `_TRACES_ENDPOINT` or
  `_LOGS_ENDPOINT`), the server reads the DSN's OTLP endpoint and header from it. `https://<key>@<host>/<project>` gives
  `https://<host>/api/<project>/integration/otlp` and `x-sentry-auth=sentry sentry_key=<key>`; a path before the project
  stays before `/api`. The resource's `deployment.environment.name` is the same environment, unless
  `OTEL_RESOURCE_ATTRIBUTES` names one. These are read into a view of the environment and never written to it, so no
  process the server starts is handed the header. An OTLP endpoint of the operator's wins, and `OTEL_SDK_DISABLED=true`
  keeps traces and logs off with errors on.
- **Unset.** Nothing of Sentry loads and no handler is added.
- **Check a DSN.** `agentrun-serve sentry-check [--message TEXT]` (or `agentrun sentry-check`, whose `--data` it takes and does not read) sends one test issue the way a fault goes
  (`where=check`), from the environment it runs in, and names its event, project, environment and service. It exits 0
  once Sentry took it, 1 when Sentry refused it (it says the status) or gave no answer within 2 s, and 2 when
  `SENTRY_DSN` names no DSN. Run it where the server or a runner runs, to prove that place reports.

`SENTRY_*` is the runner's own, as `OTEL_*` is: no run's harness, tool or computer is handed a `SENTRY_` variable, so a
Sentry SDK inside a run never reports to the operator's project.

### The server's requests

With tracing on, the server also traces each API request it answers, so a server with no runner beside it (`serve
--no-runner`, or a hosted server role) sends traces of its own. Each is one root span, made once the answer is sent,
from the request's start to its end, as the [HTTP server conventions][otel-http-spans] name it:

| Attribute | Value |
| --- | --- |
| span name | The method and the route's template: `GET /v2/runs/{run_id}`. Never the path, so a span holds no id, no query and no share's capability. |
| `http.request.method`, `http.route`, `http.response.status_code` | The request's method, the route's template as served (`/v2/...`, or a share host's `/r/v2/...`), the answer's status. |
| `agentrun.operation` | The operation's id in the OpenAPI document (`getRun`). |
| `agentrun.request_id` | The request's `x-request-id`, as its log line and any issue of it name it. |
| `error.type` | The status of a 5xx, whose span is an error. A 4xx is no error of the server's. |

The requests the server answers before its route table are traced the same way: the MCP endpoint (`POST /v2/mcp`), the
owner's session read (`GET /v2/auth/session`) and a share host's API (`/r/v2/shares`). A request no route matched (the
console's page and assets, a shared run's page, a 404 for no route) has no span, and neither does `GET /v2/health`,
`GET /v2/live` or a share host's `GET /r/v2/health`, which a platform's probes send every few seconds. Each span is a root, so
`OTEL_TRACES_SAMPLER=traceidratio` with `OTEL_TRACES_SAMPLER_ARG` keeps that share of requests. A stop waits for the
spans still batched within the traces' bound.

[otel-http-spans]: https://github.com/open-telemetry/semantic-conventions/blob/v1.37.0/docs/http/http-spans.md#http-server

### Sentry: `SENTRY_DSN`

`SENTRY_DSN` alone sends all three to one Sentry project: errors as issues, and the traces and log lines over OTLP.

- **Errors.** A fault the server did not answer on purpose becomes an issue: a request's or an MCP call's error that the
  log already prints with its stack (`agentrun-serve: Error: ...`) and answers with a 5xx. A store past its deadline is
  printed too, but its answer is `home_busy` (409, retryable), so it is no issue. So does a crash, meaning an error nothing handled in
  the runner process (its last resort) or in the server process. A crash's issue is fatal, and the exit waits for it at
  most 2 s; a Sentry that is down costs that wait, never the exit. A run's own failure, a 4xx, and every other answer
  given on purpose are no issue. An issue is tagged `service` (`OTEL_SERVICE_NAME`, else `agentrun`) and `where`
  (`request`, `mcp` or `crash`), with the request's `method`, `route` (its path, no query, a share's id in it as
  `<share>`, since a share's URL is its capability) and `request_id`, or the crash's `runner` or `process`.
- **Environment and release.** The environment is `SENTRY_ENVIRONMENT`, else the resource's
  `deployment.environment.name`, else `production`, Sentry's default. The release is `SENTRY_RELEASE`, else
  `agentrun@<version>`.
- **What is cut.** Before an issue leaves, every string in it is cut by the runner's redactor and of every OTLP
  credential, the DSN's key among them. A share's id (26 base32 letters) is cut to `<share>` there and in every log
  record, since a share's URL is its capability. The DSN's key is cut from the runner's logs and from what runs write,
  as an OTLP header value is. A stop waits up to 2 s for the issues of faults it met just before.
- **How it is sent.** The errors go through `@sentry/core` alone, with no integration: no global handler (the server's
  crash handler is added only with a DSN), no instrumentation and no OpenTelemetry provider of its own.
- **Traces and logs.** With no OTLP endpoint of its own (`OTEL_EXPORTER_OTLP_ENDPOINT`, `_TRACES_ENDPOINT` or
  `_LOGS_ENDPOINT`), the server reads the DSN's OTLP endpoint and header from it. `https://<key>@<host>/<project>` gives
  `https://<host>/api/<project>/integration/otlp` and `x-sentry-auth=sentry sentry_key=<key>`; a path before the project
  stays before `/api`. The resource's `deployment.environment.name` is the same environment, unless
  `OTEL_RESOURCE_ATTRIBUTES` names one. These are read into a view of the environment and never written to it, so no
  process the server starts is handed the header. An OTLP endpoint of the operator's wins, and `OTEL_SDK_DISABLED=true`
  keeps traces and logs off with errors on.
- **Unset.** Nothing of Sentry loads and no handler is added.
- **Check a DSN.** `agentrun-serve sentry-check [--message TEXT]` (or `agentrun sentry-check`, whose `--data` it takes and does not read) sends one test issue the way a fault goes
  (`where=check`), from the environment it runs in, and names its event, project, environment and service. It exits 0
  once Sentry took it, 1 when Sentry refused it (it says the status) or gave no answer within 2 s, and 2 when
  `SENTRY_DSN` names no DSN. Run it where the server or a runner runs, to prove that place reports.

`SENTRY_*` is the runner's own, as `OTEL_*` is: no run's harness, tool or computer is handed a `SENTRY_` variable, so a
Sentry SDK inside a run never reports to the operator's project.

To send traces to Sentry (two variables: its OTLP endpoint and its `x-sentry-auth` header) or to any other backend
through an OpenTelemetry Collector, and for what Sentry's Agents view shows of a run, see
[Send run traces to Sentry or any OpenTelemetry backend](../../docs/traces.md).

## Anonymous usage counts

The server sends six anonymous events: `server_started`, a daily `heartbeat`, `first_run_completed`, and, for
suggested agents, `suggestions_scanned`, `suggestion_discarded` and `suggested_agent_created`. Each holds a random id
kept in the data directory (`.telemetry.json`), the version, the platform and how many runs ended as a range; never a
prompt, a file, a key, a name or a repository.
`AGENTRUN_TELEMETRY=0` or `DO_NOT_TRACK=1` turns it off, as do `CI`, a test runner (`node --test`) and `--faux`; `AGENTRUN_TELEMETRY=debug` prints each
event on stderr and sends none. The start that first could send prints one notice and sends nothing at that start.
[docs/telemetry.md](../../docs/telemetry.md) lists every field.

## In a container

The image is public: `ghcr.io/parcha-ai/agentrun-server` (`:beta`, or an exact version such as `:v0.1.0-beta.27`).
`compose.yaml` at the repository's root is the one way to run it: the server, its data on a named volume, and the host's
Docker socket, so each run's Docker sandbox is a container beside the server's, its run's folder mounted from that
volume ([in the published image](#in-the-published-image)). It takes Docker Engine 26 or later, which mounts a
volume's subpath.

1. Start it (below). It needs no model key.
2. Open the console and set your password.
3. Continue with ChatGPT (Settings → Model keys, or the first screen), then run your first agent. Or add a model key
   there instead ([on a ChatGPT plan](#on-a-chatgpt-plan)).
4. Sign in with your password on any browser; the token in the log stays for scripts and the CLI.

On a fresh server with no `AGENTRUN_PUBLIC_URL`, whoever reaches the console first sets the password, so set it right after
the start, before the port is reachable by anyone else. With `AGENTRUN_PUBLIC_URL` set, the setup code the server
prints still guards it.

On a Linux host with Docker Engine 26 or later, with no checkout:

```sh
curl -fsSLO https://raw.githubusercontent.com/Parcha-ai/agentrun/main/compose.yaml
echo "DOCKER_GID=$(stat -c %g /var/run/docker.sock)" >> .env
echo "AGENTRUN_SEAL_KEY=$(openssl rand -base64 32)" >> .env && chmod 600 .env   # once; keep it
docker compose up -d
docker compose logs agentrun | grep Open
```

For a model key as well, save it in the console, or export it before `docker compose up`:

```sh
export AGENT_MODEL=openrouter/anthropic/claude-sonnet-5.5 OPENROUTER_API_KEY=...
```

The `.env` beside `compose.yaml` keeps the socket's group (`DOCKER_GID`) for every later `docker compose` command, in any
shell: compose reads it each time, and `compose.yaml` needs it to be read at all.

This `compose.yaml` passes `AGENTRUN_SEAL_KEY` from the `.env` to the server and refuses to start without it, so the key that
seals every saved key, MCP credential and sign-in is kept outside the container and the data volume. Keep that `.env`
line. A store whose secrets were sealed with another key refuses to start, and the server never makes a new key over
sealed secrets, so a lost key is not replaced: recreating the container with the same key opens the store as before.

From a checkout, the same command in its root, with `--build` to build the image from it.
`packages/serve/docker/Dockerfile` builds that image: the server and the open packages it runs, on Node 24.22.3 and Debian 13
(trixie), with git 2.47 for a source project's capture and the Docker client. Everything it keeps is under `/data`: the agent store,
the runs and the token.

The image's default command, `server-and-runner --data /data --listen 0.0.0.0 --port 7340 --drain-timeout 6s`, starts
two processes in the container: the server with `--no-runner`, and one runner on the same `/data` once the server answers
`GET /v2/health`. Each has its own store connection, so a busy runner never holds up the API. If either exits, the other
stops and the container exits non-zero. Give the image other arguments and it runs that one command, as given:
`runner --data /data --name runner-1` is a runner, and server options alone (no `server-and-runner`) are a server with
its runner in its own process. A [paired computer](#a-persons-own-computer) works under either once the runner relays,
below.

A computer provider whose machines dial the server (Fly Machines and Cloudflare; the computer package's `connectOf`,
which also says dial for E2B, Daytona or Modal made with `connect: "dial"`) works under a runner apart that knows the
server's public address, `AGENTRUN_PUBLIC_URL` (the image gives both processes the same environment). The machine dials
the server, and the server relays its socket to the runner that made it: the runner keeps its own attach hub on a
private listener (loopback; across hosts, its `AGENTRUN_RUNNER_LIVE_HOST`, which the server's `AGENTRUN_RUNNER_HOSTS`
must list; runners that are replicas with no host name of their own give both an IPv4 block instead, below), and the server reaches it only with a proof for that machine's token, that runner and a
time within 10 seconds, taken once: signed with the server's Ed25519 or ML-DSA-65 key (`AGENTRUN_RELAY_SIGNING_KEY`) for
a runner that holds public keys (`AGENTRUN_RELAY_PUBLIC_KEY`: one or more, up to 4, each Ed25519 or ML-DSA-65, their SPKI
PEMs one after another), which takes a proof good under any of them and no other proof, else an HMAC under a key derived
from the seal key (see [deploy/README.md](../../deploy/README.md), live views on a runner apart, which also says how the
server's key changes with no dial or live view refused). A dial it cannot relay (its runner gone, not answering, or restarted since) is
answered 503 in words that name the run, `a dial for run <run> (machine <machine>)`, and never the machine's token. The
runner's create, waiting for that machine, ends at once in the same words and deletes it; the run makes a new machine at
its next claim. A runner apart with no public address refuses such a create, naming the fix above,
and the server says it sooner: in `GET /v2/computers`, each dial provider's row carries `runs_refused` with that fix,
and its Test connection in Settings → Computers fails in the same words. With a runner that relays, `runs_refused` is
null.

A [paired computer](#a-persons-own-computer) takes the same relay. A run's claim on a runner that relays writes the
computer's route (a settings row: the runner, its process, the run and the hold's end), refused while a live run on a
live runner holds it, and taken from a runner that is gone or restarted, or a run that is over. Once a second the server
closes a paired computer's socket that is not where its route says (close 1001), and the driver's redial lands there:
relayed to the run's runner, or back on the server once the run releases it. The run's create waits for it about 80 s
(the driver's longest redial, a relay's connect and a hello) and fails in words naming the runner when it does not
come. `GET /v2/computers` lists the runner the hold is on (`held_on`), and the server's note when a relay was refused
(`hold_note`), each shown on the computer's row in Settings → Computers.

The token is in the log of the start that made it. A `docker stop` reaches both processes. The runner gives a busy run
6 s (`--drain-timeout 6s`) to finish its turn, so a busy `docker stop` ends in about 7.5 s; a turn cut off resumes at
the next start. Signed in with ChatGPT, a stop also waits up to 25 s for a renewal OpenAI is answering to save its new
pair, and a browser's release to its provider may take up to its 30 s cleanup bound, so the runner's close takes up to
40 s. Compose's `stop_grace_period` is 45 s, and a plain `docker stop` needs `-t 45`: Docker's default 10 s can cut
that wait short, lose the sign-in, and kill a release before it is recorded. A stop signal again while it closes (a second `docker stop`, a second Ctrl-C on a
runner started by hand) is said once and changes nothing, so that save is never cut; a close that never ends (a store
that no longer answers) ends only with SIGKILL (`docker kill`, `kill -9`). Compose publishes the port
on this machine's loopback only (port 7340, or `AGENTRUN_PORT`; set `AGENTRUN_PUBLIC_URL` with it, so the printed link names that port), and
the volume `agentrun-data` keeps `/data` across `down` and `up`. In the container the server listens on `0.0.0.0`, so
setup takes the code the start prints (`Set up this server: <url>/setup#code=<code>`), and every route but `GET /v2/capabilities` and `GET /v2/health` still needs the token. Compose's `healthcheck` and
`render.yaml`'s `healthCheckPath` are `GET /v2/health`.

`render.yaml` at the repository's root is a Render blueprint for the same image: one web service on the 1 CPU / 2 GB plan with a 10 GB disk at
`/data`. Render generates `AGENTRUN_TOKEN`, which scripts and the CLI read in the service's Environment tab, and
`AGENTRUN_SEAL_KEY`, which seals the keys, MCP server credentials and webhook trigger secrets the server saves (keep a
copy: a service that loses it loses them). With no
`AGENTRUN_PUBLIC_URL` the server takes Render's own `RENDER_EXTERNAL_URL` as its public address, so setup takes
`AGENTRUN_TOKEN` from the Environment tab, or the code the start prints in the service's log (`Set up this server: ...`). On another host, set `AGENTRUN_PUBLIC_URL` to
the address people open before the first start; without it, whoever opens the console first sets the password. Set
`AGENT_MODEL` and the provider's key there too. Render waits 30 s after SIGTERM, above the image's 6 s drain and a
signed-in stop; it does not let a service with a disk change that. It is under the 40 s the runner's close takes when a
browser's release hangs to its provider's cleanup bound, so on Render such a stop can be killed before that release is
recorded; the run resumes at the next start. It sets `AGENTRUN_RUN_USER=same` (every run as the server's own user, each still
a process of its own), as Railway's template does: neither platform has been shown to keep the image helper's file
capabilities.

A runner that refuses to claim (its run isolation refused: an `AGENTRUN_RUN_USER` it does not know, or a helper that
can't switch users) stays up and says so in the store. While every runner there has refused, and one at least is there,
the server refuses a run's start, and a message to a run, with 503 `runner_refused` in the runner's words and their fix;
`GET /v2/capabilities` has them in `runner_refused` (null otherwise); `GET /v2/health` answers 200 `degraded`, its
`runner` check `refused` and the words in `runner_refused`, so a platform's health check never restarts the service over
a setting; and a run already queued ends `failed` with error code `runner_refused`. A run a runner claimed is left to it.
A server with `--no-runner` and no runner started yet refuses nothing: runs queue for the runner to come. Once a runner
that can claim is there, the refusal is gone.

## The disk, and earlier data directories

The data directory has two parts. Its own files, the control plane, hold the agent store (`DIR/store.sqlite`, where
each run's row keeps its claim: an epoch and its holder), the token and the server's settings; only the server and its
runners open them. Everything the agents make is on the disk, `DIR/disk/`: one folder per agent, `DIR/disk/agents/<agent>/` (its id
in lower case, a dash and 16 hex digits of its SHA-256), with its runs
(`runs/<id>/`, each with `work/`, where its tools work). Nothing is copied in or out of a run's folder: where it
works, it works in that folder. A run's record is not in its folder: its row, its claim and its journal (what the run
did, in order) are rows of the store.

A data directory an earlier version wrote, with its runs under `DIR/runs/` (or a store of store version 1), is refused
at start, saying so: this version neither reads nor moves it. Keep it with that version, or start this one on a new data
directory (an empty folder, or a new volume).

When a run's folder is on the owner's Archil disk and the run has no computer, a command runs through Archil's
serverless exec, for at most 295 s. A known limit: a command, once sent, cannot be stopped. Stopping the call answers at
once, but the command runs on to its own deadline, and the run's next command, or a write to its folder, waits until it
has ended. A command not yet sent when the call is stopped is never sent.

## Back up and restore

A server is its data directory, its store and its seal key. Back up all three, together:

- **The data directory** (`--data DIR`; `/data` in the image, on the `agentrun-data` volume). It holds the runs' folders
  (`DIR/disk/`), the API token (`DIR/.token`), the password's hash (`DIR/owner.json`), the key that signs session cookies
  (`DIR/.session-secret`), the remembered public address and, on SQLite, the store. Two things are not in it. Tokens
  that `AGENTRUN_TOKEN` or `AGENTRUN_TOKENS` hand the server are in no file (a start with `AGENTRUN_TOKEN` removes `DIR/.token`):
  keep them as you keep the seal key, and hand the same ones to the restored server. With Archil on (Mode 2,
  `PUT /v2/workspace/archil`), runs' folders and uploads are on each agent's Archil disk, not in `DIR/disk/`:
  the store keeps which disk is each agent's, and the files stay on Archil, so a copy of `DIR` does not hold them.
- **The store**. On SQLite (the default) it is `DIR/store.sqlite`, in the data directory. With `AGENTRUN_STORE_URL` set to
  a Postgres, it is the schema `AGENTRUN_STORE_SCHEMA` names (`agentrun` by default) in that database.
- **The seal key**. Saved keys, MCP server credentials, webhook trigger secrets, the outbound webhook's secret and
  sign-ins are sealed under it in the store ([Tool keys](#tool-keys)). With `AGENTRUN_SEAL_KEY` set, the key is
  that value and is in no file: keep a copy of it where you keep your other secrets. Without it, the key is
  `DIR/seal/seal.key` and a copy of the data directory carries it, so anyone who holds that copy can open every
  sealed secret: keep the copy as you would the key.

To back up, stop the server and every runner on its store, then copy. A copy taken while the server runs can catch
the store between writes.

```sh
# SQLite: the whole data directory, modes kept
cp -a DIR /backups/agentrun-data
# Postgres: the store's schema (agentrun, or the one AGENTRUN_STORE_SCHEMA names), then the data directory
pg_dump --format=custom --schema=agentrun --file=/backups/agentrun-store.dump "$AGENTRUN_STORE_URL"
cp -a DIR /backups/agentrun-data
```

To restore, put the copy where `--data` points (on Postgres, `pg_restore --dbname="$AGENTRUN_STORE_URL"
/backups/agentrun-store.dump` into a database that does not hold the schema yet), and start the server with the same
`AGENTRUN_SEAL_KEY` and tokens when you set them. It comes back as it was: the same token, the same password, every agent, run and
trigger, and each sealed secret opens. A store serves one server at a time: a restored copy started while the
original still runs on the same Postgres schema is refused.

On SQLite, the first successful server open of an existing store by a different installed release keeps a pre-upgrade
database at `DIR/backups/pre-<version>.db`. An interrupted open reuses its published copy. An empty store starts without
a copy. The server keeps two published copies and needs room for a third while it takes a backup. Rebuilding a package
with the same version counts as the same release.

To restore a pre-upgrade database, stop the server and its runners. Use a clean data directory for the restored
`store.sqlite`, together with the matching data files and seal key. Keep the pre-upgrade database unchanged so it can be
restored again if needed.
Restoring into a clean directory leaves the `<store>.upgrade.json` marker behind. For an offline in-place restore, remove
the marker and move the old SQLite `-wal` and `-shm` files aside before installing the replacement database.

**Losing the seal key loses every sealed secret.** Nothing opens them without it, and the server never makes a new key
over them: a restore with the store and a missing or different key does not start. Missing, it says

```
agentrun-serve does not start: this store's secrets were sealed with another key; hand the server the original AGENTRUN_SEAL_KEY. There is no key in DIR/seal/seal.key: put the original there (mode 0600, in a 0700 directory), or hand it as AGENTRUN_SEAL_KEY.
```

and with another key it ends `The AGENTRUN_SEAL_KEY handed now is not it.` Put the original key back and start again.
Without it, that store does not start: start over on a new data directory (and, on Postgres, a new schema), which
holds no agents, runs or secrets, and enter the keys and secrets again.

## Upgrading from 0.1.0-beta.26

0.1.0-beta.27 keeps every agent in one store, `DIR/store.sqlite`, with its revisions (and this version also keeps each run
on the disk, above).
0.1.0-beta.26 and earlier kept one agent home per agent, `DIR/<agent>/agent.sqlite`, and this version does not read
those. So it refuses to start on a data directory that holds one, and names each home it found, instead of serving
it as if it had no agents.

To keep those agents and their runs, keep the earlier version on that data directory. To start this version, give it a
new data directory (a new volume), or move the old homes out of the one you have. Then create the agents again, here or
through `POST /v2/agents`. Their earlier runs stay readable where you moved them, with the earlier version.

## Capacity and health

A run is held by a runner, and how much memory it takes depends on its harness. Capabilities size what a host holds by
memory: each run reserves its harness's size out of the container's limit when it has one (cgroup), else the machine's,
less the server's own 128 MiB. The server does not refuse a start for memory: a start inserts a `queued` run, and a
runner claims it when it has a free loop (300 at once by default; `agentrun-serve runner --loops N` sets it for a
runner you start yourself).

| Harness | Reserved per run | Measured per run |
| --- | --- | --- |
| pi | 128 MiB | up to 106 MB |
| codex | 256 MiB | up to 220 MB |
| claude-agent | 288 MiB | up to 215 MB |
| opencode | 704 MiB | up to 524 MB |

The measure is a short task (write a file, read it back, answer) on a real server in a container of its own, and for
codex a long thread as well, whose app-server grows with it until Codex compacts it; the table in
`src/harness-table.ts` says how each was taken. So a 512 MB instance holds 3 pi runs, 1 codex run or 1 claude-agent run
at once (or 1 codex and 1 pi), 1 GB holds 7, 3 or 3, and 8 GB 63, 31 or 28; an opencode run, OpenCode's own process with
it, needs a 1 GB instance for one and 2 GB for two. A runner holds runs by this memory and by `--max-runs` (below): it
claims a waiting run only while the runs it holds and that run's size fit the host's memory less the server's 128 MB,
oldest first, so a run that does not fit yet waits `queued`, the runs behind it too, until one ends. A run is never
refused for a place. A 2 GB host's default count is 15, as many pi runs as fit, but it holds 6 claude-agent runs at
once, not 15. A harness whose one run
needs more than all the memory for runs (claude-agent on a host under 416 MB, opencode under 832 MB) is unavailable:
capabilities say why in its `harnesses` entry. pi always has one place, however small the host.

`--max-runs N` or `AGENTRUN_MAX_RUNS` sets that count (by default, as many as pi runs fit): the runner beside the
server claims at most that many runs at once, of any harness, and the rest wait queued. A runner of its own
(`agentrun-serve runner`) holds `--loops N`, else the same default. Capabilities report it: pi's in
`limits.max_concurrent_runs`, and each harness's own, the lower of that and what its memory holds, in its `harnesses`
entry (`max_concurrent_runs`, beside `run_memory_mib`).

A data directory serves one AgentRun Server at a time: a second server on the same data root is refused at start
(`server.lock`).

### Handing over during a rolling deploy (Postgres)

A Postgres store is served by one server at a time (its owner lock). By default a new server started beside the old one
waits for the lock and answers 503 `warming` meanwhile, and the old one closes every connection when it stops, so
callers see errors between the two. With `AGENTRUN_HANDOFF=1` on every server of the store, a platform that starts the
new instance first and stops the old one once the new one reads ready (a rolling deploy: one extra instance, none
unavailable) hands over with no failed request:

1. The new server loads and waits for the lock as a standby. `GET /v2/health` answers 200 `{"status": "standby"}`, and
   every other request it gets is held, unanswered, for up to `AGENTRUN_HANDOFF_HOLD` (default `15s`), then answered 503
   `unavailable` with `Retry-After: 1`. With `AGENTRUN_MIGRATE=off` it first checks that its schema is migrated and
   within the runner floor, and exits otherwise, so the old server keeps the store.
2. The old server, sent SIGTERM, answers health 503 `{"status": "draining"}` and keeps serving for
   `AGENTRUN_HANDOFF_LINGER` (default `2s`), each answer closing its connection, so callers reconnect to the new server.
   Once a standby waits (or `AGENTRUN_HANDOFF_STANDBY_WAIT`, default `10s`, later) it stops accepting connections,
   answers a further request on an open connection 503 with `Retry-After: 1` without starting it, ends its event
   streams, waits up to `AGENTRUN_HANDOFF_DRAIN` (default `10s`) for the requests it accepted, and stops.
3. The new server takes the lock as it is let go, finishes its start, and answers the held requests in the order they
   came, before any new one: four at a time, or `AGENTRUN_SHED_CALLER_READS` when lower, each read keeping its place
   until its answer ends (an event stream, a long poll, a write or an upgrade lets the next one go at once).

A standby that still finds the old server holding the lock `AGENTRUN_HANDOFF_TAKEOVER` (default `30s`, longer than a
whole drain) after it said it drains ends the old server's lock session and takes over; the old server's store then
refuses every call and its process exits. Set the platform's grace period above that. `GET /v2/live` answers 200
throughout. The switch is refused on SQLite. What is checked only once the new server holds the store (a seal key that
is not the store's, a migration `AGENTRUN_MIGRATE=auto` applies) can still fail after the old server has gone.

### Several servers on one store (Postgres)

With `AGENTRUN_SHARED_STORE=1` on each of them, several servers serve one Postgres store at once behind one address. A
request may reach any of them: what one takes the others read, and an `Idempotency-Key` sent to two of them starts one
run. One that stops or dies leaves the others serving.

- **What it needs.** `AGENTRUN_API_ONLY=1`, `--no-runner` with the runners started apart, `AGENTRUN_TOKEN` or
  `AGENTRUN_TOKENS` and `AGENTRUN_SEAL_KEY` the same on each, the runs' folders on Archil, and `AGENTRUN_MIGRATE=off`
  with the migrations applied before the start. A start that lacks one is refused, and says which.
- **Scripts** (`POST /v2/scripts`). A script runs on the server that took it, and its id says which: another that gets
  its answer or its stop passes the request on, over plain HTTP to that server's own address (the one it is bound to, or
  its IPv4 address, one in `AGENTRUN_RUNNER_HOSTS` first). The servers must reach each other on their port, so one
  that listens on loopback alone refuses a script, 501 `unsupported_here`: start it with `--listen 0.0.0.0`. The limits on
  how many run at once are each server's. A server that stops takes its scripts with it, past its drain.
- **Deploys.** Set `AGENTRUN_HANDOFF=1` too. A server sent SIGTERM drains as above, and leaves its callers to
  another server once that one answers them, not while it still starts.
- **Turning it on or off.** Each server holds the store's owner lock shared. One with the switch off, or a build from
  before it, holds the lock alone: it waits for every sharing server to stop, and they wait for it, so the two kinds never
  serve together. Turn it on with one server first, then add the second. To turn it off, or to go back to a build from
  before it, go down to one server first: of two that each want the store alone, the second exits after its wait.
- **A server that dies during a request** holds that request's `Idempotency-Key` for up to 30 s: a retry meanwhile is
  answered 409 `idempotency_in_progress`, and after that does the work.
- **Triggers.** The servers tell each other nothing: each looks at the store at least every 30 s, so a schedule saved on a
  server that then died is fired by another within 30 s of its time, once. A server drives at most 50 firings at once. The
  rest stay `due`, no try counted, and go oldest first as others end, on whichever server has room.
- **Paired computers.** Each is connected to one server, and the store says which, so the others show it online and start
  runs on it. When that server dies, the others show it offline within 15 s, unless it has connected to one of them.
- **Connections.** Each server opens its own pools: count `AGENTRUN_STORE_POOL_SIZE` and a few more for each against the
  database's limit.

A runs list reads each run's listing from the run's row. The server rebuilds a working run's listing at most once per
`AGENTRUN_LISTING_MIN_MS` (default 2000 ms), and each pass of that rebuild stops once its builds took
`AGENTRUN_LISTER_PASS_MS` (default 50 ms), so it never takes the server's CPU by itself, however many runs work at once.
A list that finds a listing behind builds it before answering. `GET /v2/runs/{id}` and the timeline read the run itself.
A run that ends gets its final listing in the next pass.

`GET /v2/capacity`, with the token, says how much room the runners have, read from the store alone. A server with no
runner beside it (`--no-runner`, `AGENTRUN_API_ONLY=1`) answers it for every runner on its store. Read it to size the
runners by backlog, not by CPU. It gives:

- `runs.queued`: the runs waiting for a runner now. These are queued runs, runs handed back or whose claim ran out (past
  any backoff), and parked runs with something to wake them.
- `runs.executing`: the runs a live claim holds now, on any runner.
- `runners`: each runner that said it was there in the last 30 s, by name. Each has its build's `version`, its `slots`
  (the most runs it holds at once), what it holds (`executing`), its `free_slots` and whether it `refused` to claim.
  `version` and `slots` are null for a runner of an earlier build that is still running. (On Postgres, an earlier
  runner refuses to start once the server has applied `0024_runner_capacity.sql`, so upgrade runners with the server.)
  A runner also claims by its host's memory, so a free
  slot is the most it may take.
- `free_slots`: the sum of the live runners' free slots.
- `hand_backs`: how many runs a runner gave back still running within `?window=` minutes (1 to 1440, default 15). A
  drain, a loop that closed itself and a claim given back each count; a claim whose lease ran out does not.

It names no run, agent or address. Each runner also prints metric lines in the server's log format, which a log-based
metric counts: `runner_claimed` (`took_over=1` when it took over a run whose lease ran out), `runner_hand_back` with its
`cause` (`drain`, `interrupted`, `end_retry`, `give_back`, or `claim_lost` with its `why`, and `late_ms` when its renew
deadline passed: how late that deadline fired), `runner_claim_revived` (`late_ms`) when a deadline that fired late because
the runner's process was held was followed by one renew that kept the claim, `runner_renew_keeper` (`state=kept`,
with `claims`, `renewed`, `fenced`, `busy` and `held_ms`) each time the renew keeper renewed the claims while the
runner's event loop was held (Postgres; `state=ready` at its start, `state=error` when it failed), `runner_drained` once per close that held a
run (`ms`, `held`, `left`), and `runner_gauge` every minute (`active`, `slots`, `rss_mib`, and `loop_delay_ms`, the
longest its event loop was held that minute), a log record too where logs are sent.

Each run's way from its create to its first model answer is said step by step, one line per awaited step as it ends:
`event=step run=<run id> step=<dotted name> ms=<its length>`, so the step began `ms` before `at` (a point is `ms=0`). The
server says `run.create` and `run.queued` (and, before them, for a Mode 2 start with files, `run.files.disk`,
`run.files.ready` and `run.files.copy`, its `count` of files, their `bytes` and the longest one `waited` for a copy slot,
in ms; a refused one ends on `run.files.refused`, with `why`, the step it was `in` and how many files were `copied`); the
runner `runner.*`, `claim.*` and `child.spawn`; the run's process `child.*` (its imports, `child.import`, and its spec's reads); its computer `computer.*`, the vendor's own create steps as
`computer.vendor.<step>`; and its loop `loop.*`, through `loop.model.first_token` and `loop.model.response`. A line
carries only run ids, step names, vendor labels, counts and ms, and is said with `AGENTRUN_TELEMETRY=0` too.
`node scripts/run-steps.mjs [--json] [--run <id>] [log]` reads a log (stdin when none is named) and prints each run's
steps in the order they began, each with its start's offset from the run's create and its length.

Each run's end also counts where in the run's files the secrets its caller handed it sat (its census), so a `?cut=run`
read, a share and an export still cut them once the end erased them. The runner says each count on a line of its own:

- `runner_census runner run ms files bytes capped`: a census made. `ms` is how long it took, `files` and `bytes` what it
  read, and `capped=1` when a cap cut the walk short (2,000 files, 64 MiB, a file over 256 KiB left out, a folder past the
  list's depth). `retry=1` marks the one retry below, once its census is written.
- `runner_census_failed runner run cause ms files bytes`: an end with no census within 60 s (`cause=timeout`), one whose
  count failed (the error's code or name, such as `UNAVAILABLE`), or one that can't be counted over an earlier end's
  marker (`unscanned`, `uncovered`, `locked`). `ms` is how long the end waited, `files` and `bytes` how far the count got. The end
  writes "unscanned" and the run's files are withheld (`403`) from a cut read, a share and an export. One line per end, so
  a counter of these lines counts ends.
- `runner_census_retry_failed runner run cause ms files bytes`: the one retry made no census either (`timeout`, a code or
  name), or could not write it (`moved`: a message or a later census replaced the marker first).

The lines carry counts and causes only, never a path, a file name or a value. After an end that wrote "unscanned", the
runner counts once more in the background, within its own 60 s, with the values it opened before the end erased them (a
count still going when the end stopped waiting is awaited, not started again); those values stay in the runner's memory
for up to two waits after the store erased them. A continued run whose message hands the same values again is counted in
full at its next end. One whose message hands other values locks the marker: no later end of the run counts it
(`cause=locked`), so a message can't test guesses at what the run was handed. Otherwise `agentrun-serve recensus RUN
--data DIR` counts the run again from the values its caller handed it, given as JSON on stdin (`{"model_key": ...,
"keys": {...}, "mcp_auth": {...}, "values": [...]}`), never on the command line; prefer `--values FILE` (mode 0600) or a
pipe from a secret manager to `echo`, which leaves them in the shell's history. Each path checks the values against a
keyed MAC of each value the end recorded in its marker (never the value), and writes the census only while the run's
launch still holds that marker and no secrets a later message handed. A run that ended "unscanned" before this release
kept no such record: it stays withheld.

`GET /v2/health`, with no credential like capabilities, answers `200 {status: "ok", checks: {store: "ok", disk: "ok"}}`
when the agent store opens for a read and the data directory's disk has at least 64 MiB free (`AGENTRUN_MIN_FREE_MB`),
and `503` with `status: "failing"` and which check failed (`store: "does_not_open"`, `disk: "below_floor"`, or
`disk: "cannot_check"` when the free space cannot be read) otherwise. While the server is still starting it answers `503`
with `status: "warming"` and `store: "opening"`.
It names no path, size or version. On Postgres its reads take a connection the store keeps for them alone, beside its
pool, so requests that hold every connection of the pool while the server is busy never make it read as failing.

`GET /v2/health` is the readiness check, and `GET /v2/live` is the liveness check. `GET /v2/live`, with no credential,
answers from the server's memory alone: it reads no store, file or network, so a full pool or a store that does not
answer leaves it 200. It answers `200 {status: "ok", checks: {event_loop: "ok"}}` while the server's event loop turns,
and `503` with `status: "failing"` and `event_loop: "stalled"` while the loop was held for `AGENTRUN_LIVE_STALL_MS`
(default 2000) or more within the last 5 s, measured by a timer that ticks every 250 ms. While the server is still
starting it answers `200`. Point a platform's liveness check (the one that restarts the server) at `GET /v2/live`, and its
readiness or traffic check at `GET /v2/health`: a server whose store stops answering then stops taking traffic, and a
busy one is not restarted, which would only start it cold under the same load. A platform with one check takes `GET /v2/health`, as
before.

A server whose event loop is held says what held it, in two log lines. `server_loop_stall`, after each hold of
`AGENTRUN_LIVE_STALL_MS` or more, names the requests and builds under way. `server_stall_profile` names the code: once the
loop is held for 500 ms a worker thread profiles the server's thread for 10 s, at most once in 10 minutes, and the line
gives the three busiest functions with their callers. It opens no port, and its profile is function names and line numbers,
never a value. One long native call is over before the profiler starts, so only another within the 10 s is seen.
`AGENTRUN_STALL_PROFILE=0` turns it off. A `server_stall_profile_off` line says the profiler itself failed; the server goes on.
A runner says the same in `runner_stall_profile`, with the steps its runs had open before the hold. When the hold is
still going after the profile, the worker thread writes the line itself after a line break, marked `still_held=1` with `held_ms` so far. A
supervisor that kills a runner over a stale heartbeat still gets the line. A hold in one native call, which the profiler
can't sample, is written as `profile=unanswered`, on Linux with where the kernel has the thread: `thread_state`,
`thread_wait` (the kernel function it waits in) and `thread_syscall` (the system call's number). That's one line per hold,
at most 2 KiB. A server's worker does the same, so a hold that never ends still leaves its line. A server's line also names
the requests and builds under way before the hold and, once it's over, after it (`before_doing`, `after_doing`): each
request's method and route template, never its path. A thread state that can't be read is `unknown`.

A server that falls behind refuses reads before it starts them, so a run's start, message, stop and cancel, and the
health, liveness and capabilities checks, still answer while clients poll more than it can serve. Only a read (a GET or
HEAD, after its credential is checked) is refused, with `503 unavailable`, `retryable: true`, `retry_after_ms`,
`details.reason` and a `Retry-After` header; nothing of it was read. A read is refused when:

- `loop_behind`: over the last 5 s, the 99th percentile of the event loop's lag (the measure `GET /v2/live` reads) is
  `AGENTRUN_SHED_LAG_MS` (default 500) or more, and the loop was held for `AGENTRUN_SHED_HELD_PCT` (default 50) percent
  of that time or more by holds other than its longest. One stall is not a loop behind, however long it was: once it is
  over the loop is free, and the reads that waited on it are answered. Holds one after another are. Reads are let in again
  once either falls below. A loop that falls behind
  again within 10 s of that keeps reads refused for a cool-off past it, 5 s the first time, doubling up to 30 s. The wait
  named is the cool-off plus the 5 s window.
- `server_busy`: `AGENTRUN_SHED_READS` (default 64) reads are in flight on the server. The wait named is 1 s.
- `caller_busy`: the read's caller already has as many in flight as it may. A caller is a workspace (a server token's
  `AgentRun-Workspace`), a person (its `AgentRun-Caller`) or an API key, `AGENTRUN_SHED_CALLER_READS` (default 4) each; a
  server token sent for no one, or the console's session, `AGENTRUN_SHED_HOST_READS` (default 32). The wait named is 1 s.

A server token's list of working runs in the light view (`GET /v2/runs?status=working&view=light`, a host's sweep of the
runs under way) has a lane of its own, `AGENTRUN_SHED_SWEEP_READS` (default 2), which no other caller's reads count
against, and the loop's lag and `AGENTRUN_SHED_READS` never refuse it: refusing it would send the host to read each run on
its own. The timeline's event stream and long poll (`wait_ms`) are not counted in flight, since they mostly wait; the
loop's lag still refuses them before they start. `AGENTRUN_SHED=0` turns shedding off, and a bound that is not a number of 1 or more
reads as its default; each is read at start. The `server_gauge` line, every minute, says `reads_in_flight` and how many
reads were refused that minute for each reason (`shed_loop_behind`, `shed_server_busy`, `shed_caller_busy`), beside the
loop's `loop_p99_ms`.

Each refused read is also logged, as a `read_shed` warn line naming whose lane it was: `reason`, the lane's source
(`lane`), `lane_id`, the lane's bound and reads in flight (`lane_cap`, `lane_in_flight`) and the server's
(`reads_in_flight`, `reads_cap`). `lane` is `workspace`, `person` or `key` for a caller's lane
(`AGENTRUN_SHED_CALLER_READS` each); `host` for the host lane, the reads a server token sends for no one, with no
`AgentRun-Workspace` or `AgentRun-Caller` (`AGENTRUN_SHED_HOST_READS`); `session` for the console's session (its own lane,
`AGENTRUN_SHED_HOST_READS` too); or `sweep`. So a `caller_busy` refusal says whether a caller's lane or the host lane filled.
`lane_id` is 8 hex of an HMAC of the lane under a salt drawn at each start: one lane's lines share it, no line names a
workspace, person, key or token, and after a restart the same lane has another. A lane gets at most one line every 5 s,
and the server at most 50 lines in those 5 s whatever the lanes; `refused` counts a lane's refusals since its last line,
this one included, and a `read_shed_suppressed` line says how many lines a window held back.

Every read of a run (a request, the run lister, a webhook's follower) serves its words with held values cut out, and
the server keeps what it cut so each text is cut once, not on every read. A held value saved, changed or removed has
every text cut again. A GitHub App's installation token made or gone since does not, for a text that nothing was cut of and that was read
before the token was made: it can't hold the token. A timeline's long texts are cut in a worker
thread, the longest in a process of its own sized to the memory left; a cut not made in two minutes answers 503. `AGENTRUN_CUT_CACHE_MB` (default 128, read at
start) bounds what it keeps, in MiB: past it the runs read longest ago are cut again when next read. It is bounded by
bytes, not by a count of runs, so runs read in turn stay kept however many there are while they fit. A run of 60 web
searches keeps about 300 KiB, so the default keeps about 440 such runs; the whole answers a run's view serves are kept
in two more memos of an eighth of the bound each, and the rows a read rendered (so a run read again with nothing
changed, a Timeline's long-poll among them, is not rendered again) in one of half the bound. What is kept is counted at
2 bytes a character, more than it costs the heap. An ended run's own answers (the run, its final timeline pages, its
usage, its trace) are kept whole in another of half the bound, one run taking at most a quarter of it. Each is served again only
while everything it was built from still reads the same, so a client polling a run long over is answered without its
journal being read. An installation token made after an answer was read, or gone since, leaves it kept under the same rule as a text's cut. Set it lower on a host with little memory; `0` keeps nothing (every read cuts again), and a value past 4096 reads
as 4096. A value that is not a number reads as the default.

A run that waits in its claim on its person (ask_person with its browser open, a browser hand-over) changes nothing the
run-change feed sees, so the webhook's follower reads it again, for its `run.needs_input`, every
`AGENTRUN_HELD_WAIT_REREAD_MS` (default 5000, read at start), in milliseconds: each read renders the run's view and its
timeline. A value below 250 (the feed's poll) reads as 250, one past 60000 as 60000, and one that is not a number as the
default. A larger value costs less and tells a new ask in the same claim later, by up to the interval. While no webhook
and no Slack would hear a `run.needs_input` (none set, turned off, or Slack's event off), these runs are not read at all;
one set while the server runs is heard from the follower's next pass.

A run's runner renews its claim on the run every 10 s, for a claim of 30 s. A runner that stops, or cannot renew in
time, writes nothing more to the run, and the store refuses any write under a claim the run has moved past. On SQLite
the runner counts a claim's 30 s from when the store granted it, not from when it asked, so a claim or renew that
waited for a busy disk keeps the time the store gave it; the runner still stops 5 s before the store's claim runs out.
On Postgres it counts from when it asked. On SQLite a renew runs on a connection of its own, so it never waits behind
the writes queued on the runner's. A claim's deadline that fires late (the runner's process was held: a stalled disk, a
long pause) renews the claim once before giving it up: the renew is fenced on the claim's epoch and runner, so another
runner that claimed the run meanwhile always wins, and the runner's own poll never claims a run it still holds. A
commit on its way when the deadline fired, refused on the lease that ran out, is written under the claim the renew
keeps. A renew
the store never answers in time (on SQLite, 8 s from its call, its connection's open included) still loses the run. Once the
claim lapses another runner claims the run and resumes it from its journal. A run's own computer doesn't survive a
runner loss, a crash, a server stop or a park (the claim that resumes the run starts a new one, and says so on the
timeline and, once, to the model as an "AgentRun server note"), and the agent's own computer, a persistent setting, does.
The exceptions are a park's keep: a desktop, phone or sandbox a park keeps for 10 minutes comes back to the run's resume;
and a runner taking back its own run: a claim lost while its runner goes on leaves that computer running for one minute,
and the same runner's next claim of the run (same process) attaches it again, its files, processes and folder's mount
(with its Archil credential) as they were.
One that only its runner can reach (a Docker container, a machine that dials the server) brings the run back to that
runner while it is up; a stop or cancel never waits for it, and the run's end deletes the machine. `agentrun-serve runner --check --data DIR --name N`
(or `AGENTRUN_RUNNER_NAME=N` in place of `--name`) checks the runner's environment by name (its store, its seal key,
every run-facing name its server holds, a forwarder on loopback) and whether the runner named `N` has a fresh
heartbeat: it exits 0 when both hold, 1 when either does not, and 2 when no name is given. `--check --env` checks the
environment alone, and `--check --heartbeat` the heartbeat alone ([deploy/README.md](../../deploy/README.md#the-runners-environment-runner---check)). Name a runner you start yourself with
`agentrun-serve runner --data DIR --name N`.

## Host references on runs

A host can attach an opaque reference to one run, including an inline or media run. For example,

```json
{ "host_scope": { "source": "example", "kind": "session", "id": "session-42", "version": "01" } }
```

Send it alongside the usual start fields with a server token and no `AgentRun-Caller`. Use names like the
inline agent's external source and kind. The id is 1–255 characters and the version is text of 1–128 characters.
Keep credentials out of the reference. Retries use the same reference. A follow-up, a resume and a runner
change keep it automatically. Runs sharing one agent can have different references.

Three independent startup settings default to off. Setting any one to `1` allows the server to store references.
When all are off, a start that supplies `host_scope` returns 422. A delegated caller supplying it gets 403.

| Setting | Field under `GET /v2/capabilities` → `features` |
| --- | --- |
| `AGENTRUN_TOOL_ADMISSION_V1` | `tool_admission_v1` |
| `AGENTRUN_LIVE_USAGE_V1` | `live_usage_v1` |
| `AGENTRUN_TURN_BUDGET_V1` | `turn_budget_v1` |

Clients should send a reference only when each feature they need is `true`. An absent feature is off.
This version stores the reference and leaves all three features absent even with the settings enabled.

### Reading an ended run with an unmeasured fal call

For a host using `turn_budget_v1`, an ended run remains readable if fal ran on the model key and its cost
is still unknown. The host's `GET /v2/runs/{run_id}` returns `turn_budget_unavailable` with
`reason: "fal_cost_unknown"`, `turn_id` and `usage_sequence`. It omits `turn_budget`. The missing amount
does not grant any room to spend.

A follow-up returns HTTP 409 (`not_continuable`, `details.reason` of `fal_cost_unknown`). Start a new run
if work must continue. If a receipt later confirms the cost, read the run again. The usual budget and
follow-up checks apply once usage is complete.

## Start-time switches

Some of what the server reaches is set only by its operator, in its environment when it starts. No route and no console
page sets these, so no caller of the API can widen what the server reaches; each takes a restart. A refusal one of them
causes names the variable, the value that allows it and the restart (`restart the server with
AGENTRUN_WEBHOOK_PRIVATE_TARGETS=1 to allow it, only on a machine you alone use`), with its usual error code.
`GET /v2/capabilities` lists them under `switches`, each with `on`, the `value` the server read and what it `allows`.

| Variable | What it allows | Default | Why at the start only |
| --- | --- | --- | --- |
| `AGENTRUN_MCP_ALLOW_LOOPBACK=1` | An MCP server on this machine's loopback ([MCP servers](#mcp-servers)) | off | Loopback is this machine's other services too: set it only on a machine you alone use |
| `AGENTRUN_WEBHOOK_PRIVATE_TARGETS=1` | The outbound webhook to a private network or this machine ([Webhooks](#webhooks)) | off | Whoever may set the webhook could make the server POST inside its network: only on a machine you alone use |
| `AGENTRUN_PRIVATE_HOSTS` | Bounds the private-network hosts an owner may allow an MCP server or a calendar on (Settings → MCP servers): `none` allows none (and only an empty list can be saved), or a comma list of address ranges (`10.20.0.0/16,fd12:3456::/32`) every listed host's address must also fall in. Loopback, link-local (cloud metadata) and this machine's addresses stay refused whatever it says. A value that is neither reads as `none` | unset: the owner's list holds | On a server or runner many customers share, an owner's list would reach the operator's own private network: set `none` there, on the server and on each runner (each process holds to its own) |
| `AGENTRUN_BOX_ALLOW` | The hosts a run's computer may reach: a comma list, or `none` ([A run in a Docker box](#a-run-in-a-docker-box)) | the package registries, GitHub and 1Password | A run's network is the operator's policy, not a caller's |
| `AGENTRUN_BOX_CPUS`, `AGENTRUN_BOX_MEMORY`, `AGENTRUN_BOX_PIDS` | A Docker computer's size ([Computers](#computers)) | 2 CPUs, 4 GiB, 1,024 processes | The machine's capacity is the operator's |
| `AGENTRUN_DOCKER_IMAGES` | The images an agent's own computer setting may name for a Docker sandbox, each with an optional size: a comma list of `<image> [cpus=N] [memory=N] [pids=N]`, best pinned by digest (`repo@sha256:...`); it applies to every workspace on the server ([A run in a Docker box](#a-run-in-a-docker-box)) | none: every Docker sandbox starts from `AGENTRUN_DOCKER_IMAGE` or the recipe | What runs on the machine, and how big, is the operator's |
| `AGENTRUN_BOX_MAX_TUNNELS` | How many connections a Docker computer's egress proxy holds open at once, from 1 to 256; past that a new one is answered 429 ([Computers](#computers)) | 64 | The machine's capacity is the operator's |

On a server the installer runs as a service, `agentrun service install --env AGENTRUN_MCP_ALLOW_LOOPBACK=1 --env
AGENTRUN_WEBHOOK_PRIVATE_TARGETS=1` saves the two yes-or-no switches in the service and restarts it; `--env KEY=` takes
one off.

One variable narrows what the server reaches instead: `CLUSTER_INTERNAL_CIDRS`, a comma list of address ranges that are
public address space on paper but internal where the server runs, such as a managed Kubernetes cluster's Service range.
The outbound webhook, web_fetch and web_save, and the MCP server, calendar and feed checks refuse an address in them as a
private one, and no owner's private-hosts list allows it. Unset or blank, it is GKE's default Service range,
`34.118.224.0/20`; a value replaces that (set your cluster's own ranges). A value that is not a list of ranges refuses
every outbound address until it is fixed. Each process holds to its own environment: set it on the server and on each
runner, and restart them to change it.

## Sandbox

A sandbox agent's `bash` runs in a box, a machine apart from this server. Docker is the default box and the only one offered
with no setup: a Docker container made for each run, which binds the run's `work/` and nothing else. Every other provider
whose sandbox can hold the run's folder is a box too: `daytona`, `modal`, `e2b`, `agent37`, `morph`, `cloudflare`, `fly`,
`render`, `boxd`, `groundbox`, `vercel`, `sprites`, `instabox`, `northflank`, `maritime`, `freestyle`, `archil` and `tensorlake`. Such a box runs on a sandbox computer from that provider, offered once `AGENTRUN_BOXES` lists it
and the keys its computer provider needs are set (the environment, or Settings → Computers): `AGENTRUN_BOXES=docker,e2b`
with `E2B_API_KEY` set offers both. In Mode 2 the runner starts an Archil box in the region of the disk it mounts,
using that region's account. Only AWS disks support an Archil box. The box mounts the run's folder with a temporary
credential. It pauses while the run waits for a person and resumes with its processes as they were.
A box is a provider that serves a sandbox, takes the run's folder (a bind, an Archil
mount or a synced folder), starts with no image named and keeps to the allow-list or has no network; Orgo (desktops), the
phone, the hosted browsers and smol cloud (whose disk sits where the folder would) are not. No box holds a key. A Docker
box on Linux reaches the package registries, GitHub and 1Password through a proxy, and nothing else; so does a vendor's box, through
the egress proxy its computer's init starts, and capabilities say so in its `places.boxes` entry (`none` for boxd, whose
computers have no network). Its `read`, `write` and `edit` work on that same `work/`: on this server, where the box binds it and this server
holds directory handles (Docker on Linux), else in the box. The agent's loop, its log, its model calls and every key stay
on the server. An agent says so in its [place](#place); the server says which boxes it has (`places.boxes` in its capabilities); [a run in a Docker
box](#a-run-in-a-docker-box) is what the container gets; [the box's image](#the-boxs-image) is what it starts from.
[Sandbox in 60 seconds](#sandbox-in-60-seconds) is all of it
end to end. The [published image](#in-the-published-image) hosts Docker boxes through the host's Docker socket.

### Place

A definition may name where its runs execute: `{"mode": "runner"}` or `{"mode": "sandbox", "box": ...}`, the box one of
the providers under [Computers](#computers). `place` is the v2 view of the agent's computer setting: `runner` is kind
`none`, and `sandbox` a sandbox on that provider. On the runner a run has no shell where its folder is on this
server's disk (Mode 1), and `bash` on Archil's serverless exec where it is on Archil (Mode 2), except on an Archil
region with no serverless exec (`gcp-us-central1`), where bash needs a box ([where `bash` runs](#computers)). In a sandbox the agent's `bash` runs in the named box and its
file tools (`read`, `write`, `edit`) work on the `work/` the box has ([a run in a Docker box](#a-run-in-a-docker-box)),
while the agent's loop, its log and every key stay on the server, whatever its harness. Any other shape is `422 input_invalid` on `definition.place`, whose `fix` is the change to make: the field to
remove, or the place it most likely meant, to copy (`"place": {"mode": "sandbox", "box": "docker"}`). One that names a
place keeps it, `runner` included. An edit that names no place keeps the agent's.

The box is a new agent's default machine for a shell. A new agentic agent whose definition names no place and no `tools`
is saved in the Docker box (`{"mode": "sandbox", "box": "docker"}`) wherever this server has docker, with `["bash",
"bash_background", "bash_output", "bash_input", "bash_signal", "bash_list"]`, so the agent has a shell and can run a
command in the background ([background processes](#background-processes)). The place is written on the agent's first
revision, so its answers show it. A definition that names its tools keeps exactly those, an empty list included, and
gets the box only when one of them runs only there (`bash` or a background tool). One whose tools need no shell (`[]`,
or `read`, `write`, `web_fetch` and the like) is saved with no place and runs on the runner, so its first run starts at
once instead of waiting on a container. The browser needs no shell either: `["bash", "browser"]` gets the box, with
the browser beside it (it runs on the runner, see below), and `["read", "browser"]` runs on the runner. A workflow is
never given a box.

Where a new agent with no place goes, by mode:

- **Docker's box available:** it gets the box (`default_place` is `{"mode": "sandbox", "box": "docker"}`, no
  `default_reason`), as above.
- **No Docker, and the runner has no shell (Mode 1): refused, `name a box`.** A new agent that would get the box (no
  tools named, or a shell tool) is `422 input_invalid` with `{field: "definition.place", reason: "missing"}`, and so is an
  edit that would save such a revision: `name a box: this server has no Docker box for a new agent. Set place to {mode:
  sandbox, box: <one of: daytona, e2b>}, or to {mode: runner} to run without a shell. docker: <why>.` The words list the
  boxes this server has (`<none is set up>` when it has none), and its `fix` says the same, so no box is picked for it:
  the default box is the one whose provider descriptor sets `defaultBox` (Docker's), never another box that answers. They
  end with why Docker's box is not here, in its entry's own words and fix (joining the docker group, say). A template
  apply, or an `agentrun deploy`, of a package that names no `tools` and no `computer` list is refused the same way,
  whatever MCP tools it ticks: it is the agent that gets the box where Docker is here. Its `dry_run` is refused
  alike, with no plan. `default_place` is `null`, and
  `default_reason` carries those words. A definition with no place that names a shell tool and the browser is refused
  the same way: it is the agent that would get the box.
- **No Docker, in Mode 2:** not refused. The runner's shell is Archil's serverless exec, so a new agent with no place
  saves for the runner as before, and `default_place` is `{"mode": "runner"}`, no `default_reason`. A background tool
  still runs in a box alone, so naming one with no place is refused at the tool.
- **Mode 2 on an Archil region with no serverless exec (`gcp-us-central1`), Docker or not: bash needs a box.** The
  runner has no shell there and Docker's box can't mount Archil, so a new agent with a shell tool and no computer is
  refused at `definition.computer`, "Agents without a computer have no shell on this server. Give the agent a sandbox
  computer to use bash: …", and `default_place` is `null` with those words in `default_reason` ([where `bash`
  runs](#computers)). What an agent's owner or its run is told never names the region; the start banner does.

A definition that names its place, the runner included, a workflow, and one whose tools need no shell save as before in
every mode, and so does a package that names its tools (`tools: []` included) or its computer list. An agent saved
before this change with no place and no tools keeps running on the runner: the store holds its tools as `[]`.

`capabilities.places.default_place` is always sent: the place a new agent with a shell gets here, and where a revision
that names no place and has a shell tool runs; `null` means no default, so a new agent names its place. It is worked out
again at each run, the same way as at create: an agentic revision with no place and a shell tool runs in the Docker box
wherever this server has docker now, on the runner in Mode 2, and in Mode 1 with no Docker its run is `409
agent_not_runnable` in the `name a box` words. A workflow and a revision whose tools need no shell run on the
runner. `default_reason` is there exactly when `default_place` is `null`; a client tells
the cases apart by `default_place === null`, never by reading `default_reason`. Docker's own reason is on its entry in
`boxes`. The console's new-agent form starts on `default_place`, with bash ticked when that place is a sandbox; with
`null`, it starts on neither the server nor a box, Create waits until one is chosen, and its picker says each box's
reason, and, with no box set up, that the agent needs one set up or On the server chosen.
What a person picks or unticks there is what is sent.

A run runs in its revision's place, else where `default_place` says at that run (a workflow and a revision whose tools need
no shell on the runner). A run request names no place: `POST /agents/{id}/runs`
with `place` is `422 input_invalid`, as with any field the body does not keep. The run keeps the place it resolved to,
and `GET /v2/runs/{id}` shows it as `place`. A harness's own tools in the box, when they come, will be an option of
`sandbox` (such as `native_tools: true`), never a third mode.

`bash` may be named only by an agentic definition whose place is a sandbox (`422` on a runner, named or by default, with
the sandbox place as its `fix`), or, in Mode 2, by one on the runner, where `bash` runs on Archil's serverless exec
([where `bash` runs](#computers)), except on an Archil region with no serverless exec (`gcp-us-central1`), where bash
needs a box; the background tools run in a box alone, in either mode. A workflow's place is `runner`
or none (`422` on a sandbox, with the runner place as its `fix`). In `capabilities.tools`, `bash` is `available: false`
with a `reason` (`no box is set up on this server: …`, each box's own reason) when no box this server has can run it and
the server is in Mode 1.

`GET /v2/capabilities` lists `places`: the modes, the default, a new agent's place, and each box with `available`, its `state` (`ready` or
`unavailable`) and, when it is unavailable, the `reason`.
A definition naming a box this server does not have saves with a warning on `definition.place`, and a run of it is
`409 agent_not_runnable` with `details.box`. `GET /v2/openapi.json` marks `definition.place`, the run's `place` and
`capabilities.places` `x-agentrun-serve: "place/1"`, and `default_place` and `default_reason` `"place/5"` (`default_place`
replaced `places.default`, and took `null` at place/5).

### A run in a Docker box

With docker on (by default, when `AGENTRUN_BOXES` is not set; or listed in it) and a Docker daemon this server's user
may use, a run whose place is
`{"mode": "sandbox", "box": "docker"}` gets one container, made at the run's first tool call that uses it (`bash`, a
file tool, a background program), after its first model request; a run that calls none of them makes none. Those four tools are pi's own, on every harness. `bash` runs in the container. `read`, `write` and `edit`
run on this server, on the `work/` the container binds, because a `docker exec` costs half a second or more per call:
they follow no link anywhere on the way (one pointing inside `work/` included), take only a regular file with one hard
link, and write through a temporary file renamed over the old one, keeping its mode (a new file is `0644`). A refusal
says so and names the box's path; `bash`, in the container, can still reach the file. Where this server reaches
directories by path (no `/proc/self/fd`, as on macOS), or a box binds nothing, all four run in the container.
`web_fetch`, `web_search` and monid's endpoints stay on this server, and so do
the run's loop, its log, its model calls and every key. What the server itself files in `work/` (monid's long answers,
the browser's evidence, a screenshot's `save_as`, its downloads) never goes through a link a box's command planted
there: each directory is held open on the way (`/proc/self/fd`), and a link anywhere on the way, or at the name itself,
is refused. On a host without `/proc/self/fd` (macOS) each open refuses a link anywhere in the path
(`O_NOFOLLOW_ANY`). What `browser_upload` hands a page is read the same way, so a link in `work/` never hands it a
file of this machine. The browser runs in a sandbox place as on the runner: its sessions are the runner's (the
vendor's key never enters the box), and the agent's own tools in the box see what it files in `work/`.

- The container binds the run's `work/` alone, read-write, at `/workspace`, where the tools start. Nothing
  else of the data directory enters it. `read`, `write` and `edit` take a path in that directory, relative or absolute,
  or under the run's own `work/` on this machine, which names the same file there (another harness's cwd may name
  one); any other (another path of this machine, `..` out of it, `~`) is refused as outside the workspace, and their
  errors name the box's paths, never this machine's. A mount source that is, or passes through, a link below the data directory is
  refused: the tool call fails, and no container is made. The data directory is resolved to its real path once, at start.
- It has no network of Docker's (`--network none`). On Linux, with a Docker daemon of this machine's own, it reaches a
  list of hosts alone, on ports 80 and 443, through the run's egress proxy. The list, by default: `pypi.org`,
  `files.pythonhosted.org`, `registry.npmjs.org`, `registry.yarnpkg.com`, `github.com`, `codeload.github.com`, `api.github.com`,
  and for the 1Password CLI `cache.agilebits.com`, `*.1password.com`, `*.1password.eu` and `*.1password.ca`.
  `AGENTRUN_BOX_ALLOW` replaces it with a comma list of host names, such as
  `pypi.org,files.pythonhosted.org,registry.npmjs.org,registry.yarnpkg.com,github.com,codeload.github.com,api.github.com,deb.debian.org`
  to add one (`*.example.com` names the hosts below `example.com`); `AGENTRUN_BOX_ALLOW=none` is the box offline, as it
  was: no proxy, no network at all ([start-time switches](#start-time-switches)). `*`, an address or a CIDR refuses the start.
  - How: the run's process starts the proxy with the list on a Unix socket in a directory of its own under
    `/tmp/agentrun-egress-<uid>/`, bound into the box read-only at `/run/agentrun/egress/`. A `socat` in the box relays
    `127.0.0.1:3128` to it, and `HTTP_PROXY` and `HTTPS_PROXY` (and their lowercase twins) name that port, with
    `NO_PROXY` for loopback. pip, npm, git and curl read them. A program that skips them has no route out.
  - A host off the list, an address and any other port are refused before any lookup, in words: `403 example.com is
    not on this box's network list: use web_fetch for web pages, or ask the operator to add it to AGENTRUN_BOX_ALLOW`.
    So is a listed name whose address is private, this machine's or a cloud's metadata. The proxy holds no key and adds
    none. Its decisions are in the run's process log (`box_egress`: host, port, address, class).
  - Only a Docker daemon on this same Linux machine can reach the proxy's socket. The server checks it once, at start,
    and fails closed: the box has the list only when this machine is Linux, the docker CLI's endpoint is a local unix
    socket, and `docker info` answers within 5 s with Linux containers on this machine's own kernel, keeping its data
    in a directory this server sees. The kernel is the evidence, not the runtime's name:
    - a Docker whose kernel differs from this server's (Docker Desktop on a Mac, OrbStack, Colima) sees a socket bound
      in from the host but cannot connect to it, so its box has no network;
    - a Docker on this server's kernel passes whatever it calls itself, if its data directory is one this server sees:
      Docker Desktop with WSL2 shares the kernel string, but keeps its data outside the distro, so it gets none unless
      the distro has that directory (`/var/lib/docker`); where it passes, the proxy enforces the list as anywhere;
    - a server in a container given the host's docker socket shares the host's kernel but not its files (docker
      info's `DockerRootDir` is not there), so its box has no network rather than every tool call failing.

    Capabilities and the banner say why, naming what was found: `docker boxes have no network: this Docker (OrbStack)
    runs in a VM (its kernel is "6.15.11-orbstack-…", this machine's "6.1.0-…") that can't reach this server's egress
    proxy yet`. At each start the server removes the proxy directories of runs that are gone (a socket that refuses a
    connect, over a minute old); a live run's, of any server of this user's, stays.
  - On a Mac, where Docker runs in a VM, a socket bound in from the Mac does not connect, so the proxy runs inside the
    VM instead: one container per server, `agentrun-egress-<12 hex of the data root>`, labelled `agentrun.egress`. It
    is `node:22.23.5-trixie-slim` pinned by digest, with the kernel's two proxy files and a short entry bound read-only from
    `<data>/egress/`, the list as its one variable, a read-only root, no capability, the server's uid:gid, 256 MiB and
    256 processes. It listens on a Unix socket in a tmpfs volume of the same name, owned by the server's uid, and the
    box mounts that volume read-only at `/run/agentrun/egress/`. The box keeps `--network none`, its `socat` and its
    proxy variables; the proxy container is the only container with a network (Docker's default), and it publishes no
    port. The server turns this on only when `docker info` names a VM runtime it knows, on a kernel that is not the
    Mac's: `Operating System: Docker Desktop` (Docker Desktop), `OrbStack` (OrbStack), or a host name of `colima` or
    `colima-<profile>` (colima). Anything else on a Mac (Rancher Desktop, a Podman machine, a colima whose host name
    was changed, a daemon elsewhere) has no network, and `network_reason` says what was seen. At each start, before any
    run gets the volume's name, the server makes the volume if it is missing; a volume named exactly this server's
    `agentrun-egress-<12 hex>` that lacks its label (Docker made it with its defaults when a box mounted it first) is
    replaced, and no other volume is touched. It removes every container of its own label, pulls the image once if
    Docker lacks it, starts the proxy and waits up to 10 s for it to say it is ready; until then, and if it never does,
    the box's network is `none` with why. Docker restarts a proxy that dies (`--restart unless-stopped`); the server
    starts one that is gone again within about 10 s; its stop removes it, by the id Docker gave it, never by its name.
    Linux keeps the path above, unchanged.
    - The proxy's code is bound from the data directory (`<data>/egress/`), so Docker Desktop must share that path with its
      VM. The default data directory, under your home in `/Users`, is shared. One elsewhere (`XDG_DATA_HOME` or `--data`
      outside Docker Desktop's shared paths) makes the bind fail: the box's network is then `none`, and `network_reason`
      says the proxy did not start. Add the path under Docker Desktop's Settings > Resources > File sharing, or keep the
      data directory under `/Users`.
  - The proxy container's own threat model, on a Mac. It has a network: Docker's bridge, the VM's NAT, then the Mac, its
    LAN and the internet. Nothing reaches it but through the socket in the volume: no TCP listener, no published port,
    no Docker socket, no key, and a variable that is the list alone; its entry refuses to start with no list, since a
    proxy with none would reach every public host. The host list comes first, so an unlisted name is never looked up
    and an address is never dialled: `host.docker.internal`, `gateway.docker.internal`, `host.orb.internal`,
    `host.lima.internal` and the VM's own addresses cannot even be asked for. A listed name that resolves to the VM or
    the Mac is refused by the same address rule as on Linux: OrbStack's Mac host and gateway (seen at addresses in
    `0.0.0.0/8`, which the rule refuses as unspecified; OrbStack's docs do not name them), Docker Desktop's VM network
    and colima's host address (both in RFC 1918 private space), the Docker bridge, a home LAN, a Tailscale address,
    cloud metadata and IPv6 unique local. What stays: the rule checks the container's own interfaces, not the Mac's, so
    a listed name that DNS points at the Mac's public address, or at the router through hairpin NAT, would be dialled;
    and the cap of 256 connections open at once is the server's, shared by all its runs, not each run's, so one run that
    holds many open can starve the others until its connections close.
  - Capabilities give the list as `places.allow`, and each box's `network`: `allowlist` or `none`, with
    `network_reason` when an available box has none. An image with no `socat` gets no network, and the run's timeline
    says so once.
  - What it allows, and what it does not: a box reaches no cloud metadata address, nothing of this machine or its
    network, and no resolver, so no name leaves this machine but a listed one. It can send what its run has to a listed
    host with the agent's own credentials (an `npm publish`, a `git push`), as `web_fetch` can send to any public host.
  Docker still binds its copies of this machine's
  `/etc/resolv.conf`, `/etc/hostname` and `/etc/hosts` into it, read-only, so a box's command can read this machine's
  resolver settings (its nameservers and search domains), with no network to use them. Its environment is
  `LANG=C.UTF-8` and `HOME=/tmp` and the image's own: never this server's, so no key or token is in it. It runs as this
  server's uid:gid, so what it writes in `work/` stays this server's. It starts from [the box's image](#the-boxs-image).
  It may use 2 CPUs' time, 4 GiB of memory, swap included, and 1,024 processes and threads (`--cpu-period 100000
  --cpu-quota 200000 --memory 4096m --memory-swap 4096m --pids-limit 1024`), so a runaway build or a fork bomb stops in
  the box. `AGENTRUN_BOX_CPUS`, `AGENTRUN_BOX_MEMORY` and `AGENTRUN_BOX_PIDS` change them, for Docker computers only
  ([a Docker computer's size](#computers); [start-time switches](#start-time-switches)). `AGENTRUN_BOX_CPUS` caps CPU
  time, as a CFS quota (the cap `--cpus` sets), so it holds whatever CPU count Docker's VM has, and where the kernel
  gives Docker no CPU controller (a rootless Docker without one delegated), Docker ignores it with a warning.
- `bash` takes pi's `{command, timeout?}`, `timeout` in seconds, 300 when the call names none; a timeout kills the
  command's process group in the container. Its answer is its output's last 2,000 lines or 50 KB. Each call is a fresh
  shell in `work/`.
- A command that should outlive one call (a server, a watcher, a long build) goes in the background instead
  ([background processes](#background-processes)).
- It has no capability and can gain none (`--cap-drop ALL`, `--security-opt no-new-privileges`), so even as root (a
  server run as uid 0) it cannot make a device node in `work/`. Its Docker daemon must be this machine's: where
  `DOCKER_HOST`, or the docker context, names another machine (tcp://, ssh://), no box is made, since that daemon would
  bind its own paths, and the refusal says which setting to undo.
- The container is labelled `agentrun.run=<run id>`, and the label is its only record. A run's process that starts again
  after a crash finds it by the label and first kills the commands the dead process left running. It is destroyed when
  the run ends (completed, failed or cancelled: a follow-up after a completed run gets a fresh one, with the same
  `work/`) and when the run is archived. A start destroys every such container whose run has ended or is archived; one
  of a run this data directory does not know is left to its 24-hour lifetime.

### Background processes

An agent whose place is a sandbox may also name `bash_background`, `bash_output`, `bash_input`, `bash_signal` and
`bash_list`, to run a command that outlives one call: a dev server, a watcher, a long build, a program that reads its
input as it goes. Each call is one short command in the run's box, on the same path as `bash`, so they work on every box
`bash` runs on, and nothing new runs on this server.

The permission gate holds all five to `bash`'s setting (none is a settings key of its own, so no setting of one lifts
`bash`'s), and `capabilities.tools` and an agent's `tools` show each as the gate takes it, `permission_from` being
where `bash`'s setting came from:

- `bash: deny` refuses all five, as it refuses `bash`, with no shell at all.
- `bash: ask` parks only the calls that start or feed a process: `bash_background` and `bash_input` (and `bash`
  itself), each under its own name, so an approval runs that call. `bash_output`, `bash_list` and `bash_signal` run
  unasked: they reach only the processes this run started, by its own ids (another run's id, or one never started, is
  answered "there is no background process"), so watching an approved process costs no approval per page. They run so
  on a server with accounts off too, where an ask is refused. Only an `ask` set as written lets them: where `bash` asks
  because its setting is a value not offered, or because the settings file never read, they ask too. A save of the
  settings as served keeps that stand-in, and the file keeps the value as written; only a different permission sets it.
- `bash: allow` runs all five.

- `bash_background {command}` starts the command from `work/`, in a fresh shell (`bash`, else `sh`) under a session of
  its own (`setsid`, its runner under `nohup`), and answers its id (`"1"`, then `"2"`, and on) at once. Its stdout and
  stderr go together to `work/background/<id>/output.log`, beside `command`, `started`, `pid` (its process group) and,
  once it ends, `exit` (its code; 128 + n for signal n). The run's files show them (`GET /v2/runs/{id}/files`), so the
  console and the API show each log, during the run and after it.
- Those files are for people to read: the run's own file tools can write anything in `work/`, so no call trusts one.
  The group a signal goes to, the exit code, the start time, the command and the run's-end mark are kept in the box's
  own directory (its `TMPDIR`, else `/tmp`), out of `work/`. A copy in `work/` is written from inside
  `work/background/<id>`, entered and checked by its real path, to a new file of a name no one can guess, created and
  written in one exclusive open, then renamed over its name; so a link planted at the name or at the directory is never
  followed, and a real directory standing at the name skips that copy (as does a failed check). At the run's end every
  copy (`command` and `started` among them) is written again, so a link planted at one since its start does not stay.
  `output.log` is opened first and then checked as opened (through `/proc`: the file reached is
  `work/background/<id>/output.log` itself, by its real path, and a regular file), and every read is of that open file,
  so a link swapped in after the check is never read. A link planted at it is refused, saying so; a box with no `/proc`
  to check by refuses every log, saying that instead. A directory made in `work/background/` that this box did not
  start reads as "not started in this box", and is never signalled.
- A process runs until no live process of its group is left: a child the command starts with `&` (a server, its
  output sent elsewhere) keeps it running, counted against the cap, signalled with it and ended at the run's end; its
  exit code is the shell's.
- A child that leaves the process group (one that calls `setsid`, a daemon that detaches) is not tracked: it is not
  counted against the cap, no `bash_signal` reaches it, and the run's end does not end it. Only the box's end (its
  destroy at the run's end) or its 24-hour lifetime ends it; the box's process limit (`AGENTRUN_BOX_PIDS`) only bounds
  how many processes there can be.
- A process whose runner ended before it did (its box was replaced, or the runner was killed) reads as gone, its exit
  code not known.
- When a process ends and the model has not read how (no `bash_output`, `bash_signal` or `bash_list` answer said so), a
  Claude or Codex run held open for its attached terminal, or with a turn in flight, is told once, in a message the
  runner writes: the id, the command, how it ended, how long it ran and the last 2 KB of its log, marked as output from
  the box and cut of secrets as a tool result is. The answer to the start says so while the run stays open for it. The
  message starts the next turn between turns, steers the turn in flight where the harness steers and otherwise follows
  it, goes through the run's cap like any turn, and shows in the terminal and the timeline as a notice from the server.
  The look is one process listing every 5 seconds, made only while the run has a process running, never a model request;
  the journal keeps which were told.
- At most 8 run at once in a run's box: a ninth start is refused, saying so, until one ends. Each log keeps the first
  16 MiB of the output; later output is dropped while the process runs on, and `bash_output` says so.
- `bash_background {command, tty: true}` runs the command on a terminal instead: `script -qfec` (util-linux) in the box
  gives it a pty, so a program that needs one works (a prompt, a REPL, a progress display). Paging, input and signals are
  the same calls: the log holds what the terminal shows (input echoed, lines ending in `\r\n`), `bash_input` types into
  the terminal, and `bash_signal` reaches the terminal's processes: `INT` goes to its foreground job, as Ctrl-C does, so an
  interactive shell's running command stops and the shell runs on; `TERM` and `KILL` go to every process group of the
  terminal's session. That session is tracked as the process: a child its command leaves running on the terminal keeps
  the process running, counted against the cap, reached by `bash_signal` and ended at the run's end, after `script`
  itself is gone. A box with no `script`, or with another `script` than util-linux's (busybox's takes no `-e`, and without it
  always exits 0, so the command's exit code would be lost), refuses `tty: true`, saying so, and starts nothing. `bash_list` marks such a
  process `(tty)`.
- `bash_output {id, offset?, max_bytes?}` reads the log from a byte offset (0 when absent), at most 48 KiB a call (the
  default), never splitting a character (a page too small for the character it starts at is refused, saying so): whether the process still runs, its exit code once it ended, the log's size,
  and the offset to read from next. Once it says the process ended, the log is whole.
- `bash_input {id, text, close?}` writes `text` to the process's stdin as given (end a line with `\n`), at most 64 KiB a
  call; `close: true` closes its stdin after it, so the process reads the end of its input. The stdin is a fifo in the
  box's `TMPDIR` (else `/tmp`), never in `work/`.
- `bash_signal {id, signal}` sends the process's group `TERM`, `INT` or `KILL`, and answers its state after up to 2 s.
- `bash_list` names each process: running or how it ended, its output's size, when it started and its command's start
  (every running one, then the newest that ended, 40 at most).
- The run's end ends them: before its box is copied back and destroyed, the server sends each running group `TERM`,
  then `KILL` after 3 s, and marks each with `ended` beside its log, which stays in the run's files; the server's log says
  `background_ended` with how many. A follow-up's box starts with none running, and its ids go on from the last.

### Process confinement

Set `AGENTRUN_PROCESS_CONFINEMENT=strict` on the server and each runner to require the Linux jail for scripts,
workflow code and interactive panes, even on a private machine. Unknown nonempty values also select strict mode.
Install the matching `agentrun-jail` with the runner. An unavailable jail fails the affected operation. Other tools
and runs can still start.

A runner serving others always requires these jails, even with `AGENTRUN_SCRIPT_JAIL=off`. This includes a
standalone runner that cannot verify an owner-only server. Serve checks the server's callers at claim time,
including on resume, and checks them again for each new terminal. The MCP endpoint checks on each script call.
Confined Codex panes use the CLI's own model catalog without an extra unjailed lookup. Trusted binary
installation and verification remain runner setup. To offer media programs or the remote script API,
explicitly set `AGENTRUN_SCRIPT_JAIL=required` as well. Strict confinement alone does not enable those APIs.

Strict mode also refuses ordinary CLI harness and recipe runs at claim time, before opening the run's keys,
and refuses recipe checks. Their current launch interface cannot restrict descendants to the invocation's
endpoints. Use pi or a supported jailed pane. A media program runs in the script jail on each claim, including
after a job wakes it, even when its agent normally uses a CLI. With `AGENTRUN_PROCESS_CONFINEMENT` unset or `local`, ordinary
CLI runs retain their existing access even on shared runners. Linux `no_new_privs` limits privilege changes.
Proxy variables configure cooperative clients and leave direct network access possible. Treat CLI installation
and sign-in as separate trusted operator actions. This setting does not change computer or host tool egress.

### A pane's jail

EXPERIMENTAL (`AGENTRUN_EXPERIMENTAL_CODEX_TUI=1`, a run started with `pane: "codex"`). A pane's agent loop (Codex's
`app-server`) runs on this server, beside the server's keys and other runs' folders, so it runs in a jail of its own:
`agentrun-jail pane`, which the image carries at `/usr/local/bin/agentrun-jail`. Inside it, the CLI reads its own install
and nothing else of the disk, writes its home and its working folder, connects over TCP to its model proxy, its sandbox's
bridge and its MCP server on the server's loopback (each behind a key of its own) and to no port below 1024, starts with
the environment its driver names and none of the server's, and can signal its own processes alone. Its commands run in
the run's sandbox, never in the jail.

On runners with `run_isolation: "uid"`, each Codex, Claude Code or agy pane reserves one runner account. The
version check and CLI run under that account. Codex clients share an app-server. Claude Code and agy can open
several terminals on the same account. Closing one terminal leaves the others running. Parking or stopping
the pane returns the account after the final journal update and cleanup. Waking it restores the conversation
in a fresh folder on the next available account. If you install `agentrun-jail` separately, update it with
the runner. A jail that rejects terminal sessions fails the startup check before the first attach.
Before opening a Codex, Claude Code or agy pane, the runner checks whether the jail can
confine that CLI's files. A shared server requires a working jail, even with a reserved account.
This also applies when the runner cannot verify who the server serves, including standalone runners.
If the check fails, use a runner with a compatible kernel and the matching `agentrun-jail` binary.

The runner logs `pane_isolation: A` for a dedicated uid, `B` for Linux 6.12's Landlock signal scope
(Landlock ABI 6), or `A+B` for both. Both tiers enforce file rules. The CLI may need a specific tier
as described below.

Only a server private to its owner can fall back when the host lacks support. The CLI then keeps
its assigned account if any, otherwise it runs as the server's user. The runner logs
`pane_isolation: none` with the reason. Its file reads are unconfined. The runner checks the
server's current callers again before starting each new terminal. Other jail errors fail the pane.

Where a pane has a dedicated account (tier A or A+B), the runner records its uid at startup. The jail checks the
same uid each time it starts a CLI for that pane. If you install the runner and `agentrun-jail` separately on such a
host, update both together. The container image already pairs them.

Where supported, the owner-only fallback uses the network-only jail (`agentrun-jail pane --network-only`).
- Its TCP sockets are held to loopback, and Landlock's TCP rule allows connects only to its own ports. So it reaches its
  model proxy, bridge and MCP server, and nothing else: no metadata service, no other host, no other server port.
- It reads no other process's `/proc/<pid>/environ` (Landlock's process rule).
- Its files stay unconfined.

That needs Linux 6.7 (Landlock ABI 4) and a seccomp listener. The log line says which held, after the why:
`pane_isolation: none (<why>; network: TCP to its own ports on loopback alone)`, or `network: open: <why>`. A failure
of the network-only jail other than the host's facts fails the pane, as the jail's does.

A Claude Code pane (`pane: "claude"`) needs its own uid (tier A or A+B) on a shared server.
Claude Code reads `/proc/self` at startup, and the jail grants access to `/proc` only with a dedicated uid.
On a host with tier B alone, only the owner-only fallback is available.

An agy pane (`pane: "agy"`) keeps the jail's file and signal rules when the host supports its two private loopback
listeners. The jail supplies both sockets for the language server. agy reads `/etc/hosts` to resolve localhost and
runs interactive `!` commands through the sandbox shell. Look for `pane_isolation: A`, `B` or `A+B` in the runner log.

The listeners need a seccomp listener and a kernel with TCP-MD5 (`CONFIG_TCP_MD5SIG`). If those listeners are
unavailable, agy requires another runner on a shared server. An owner-only server can use the fallback above.

On a server that serves others (a public URL, an
address that is not loopback, more than one caller), agy is off with OpenCode, Goose and Cursor unless
`AGENTRUN_SERVE_HARNESSES` names it; a list, once set, is the whole offer, so it names every harness the server offers.
The start's `harness_offers` log line names the harnesses off for serving others and that setting, which the API's
`harness_not_allowed` refusal never names.

Cursor is for a server its owner alone uses. Cursor's CLI takes the key itself, not a short-lived stand-in, so every run
of Cursor holds the owner's `CURSOR_API_KEY`, and anyone who can start or message a run could have it read. Name `cursor`
in `AGENTRUN_SERVE_HARNESSES` on a server that serves others only when everyone who reaches it may hold that key. Make a
separate key for the server, so it can be revoked in Cursor without touching the owner's other uses.

The tier and network rule are logged separately. Shared and strict panes require `network: loopback`.
The jail checks the socket listener on the version probe and on every launch, including retries. If the
listener fails, the CLI cannot start under the weaker rule. On a private runner outside strict mode,
`network: port` means TCP to **any address** on the allowed ports (all at least 1024). `network: unknown`
means the helper did not report its network rule. Upgrade the helper before sharing that runner.

### The box's image

A Docker box's computer starts from the computer package's own image by default: python 3.12 (`python:3.12-slim`,
pinned by its digest) with git, curl, node and npm, rg and `socat` (the relay to the computer's egress proxy), about
360 MB. Its recipe is `DOCKER_RECIPE` in `packages/computer/src/docker/image.ts`. The Docker provider builds it on the
first run that needs it, tags it with the recipe's hash (`agentrun-computer:<12 hex>`) and labels it with the whole hash
(`agentrun.computer.recipe`), and builds again only when the recipe changes; the run waiting on the build shows it on its
timeline. Nothing is built or pulled at the server's start. Images of older recipes stay until you remove them:
`docker image ls --filter label=agentrun.computer.recipe` lists them. An `agentrun-box:*` image an earlier server built
is used by nothing: `docker image rm` it.

A box reaches its package registries, so `pip install` and `npm install` work in it, but not `apt-get`: the box runs as
this server's user, with no root. For other tools, name another image in `AGENTRUN_DOCKER_IMAGE`: the provider then pulls
it on the first run that needs it, and builds nothing. This image is the Docker box's alone: a box on another provider
starts from that provider's own.

```sh
AGENTRUN_DOCKER_IMAGE=python:3.12-bookworm AGENTRUN_BOXES=docker node packages/serve/dist/cli.js
```

**An agent's own image.** `AGENTRUN_DOCKER_IMAGE` is every Docker box's image. To let an agent start from another,
list it in `AGENTRUN_DOCKER_IMAGES`, and name it in that agent's computer setting (`computer.image`, or the Image field
under Settings → Computers in the agent's editor, shown only while the list names an image). The list is the server's,
not an agent's or a workspace's: every agent in every workspace on the server may name any image on it. A name must match
an entry exactly; any other (another tag of a listed repository included) is refused when the run's computer starts, in
words that name the image asked for and never the list. Each entry may carry its own size, which replaces
`AGENTRUN_BOX_CPUS`, `_MEMORY` and `_PIDS` for that image, field by field, so an agent that names a large image gets a
large box while one that names none keeps the default:

```sh
AGENTRUN_DOCKER_IMAGES="ghcr.io/acme/build-box@sha256:<digest> cpus=8 memory=24g pids=8192,python:3.12-bookworm" \
  AGENTRUN_BOXES=docker node packages/serve/dist/cli.js
```

List an image by its digest (`repo@sha256:...`), not a tag. The provider pulls a listed image only when it is missing
from the server's Docker, as it pulls `AGENTRUN_DOCKER_IMAGE`, and a tag is accepted as written: a tag pushed again
later is not pulled again where an old copy is present, yet a new machine pulls the new one, while a digest names one image. An image that
needs a registry login needs it where the server's Docker runs.

A size is checked as the Docker provider checks it, and the server's start refuses an entry it would refuse, or a word
other than `cpus`, `memory` and `pids`. Unset or blank, no agent may name an image, as before.

`python:3.12-bookworm` adds compilers and the build tools of Debian's `buildpack-deps`. To bring your own, build one
`FROM` the base you want, tag it, and name the tag. An image based on Debian has what a box needs to run commands:
`sh`, `sleep` and `setsid`, and `bash` for the `bash` tool when there is one (else `sh`). The image's own entrypoint
never runs; the box's first process is a `sleep` of its lifetime.

**The media image.** For an agent that makes video, the computer package keeps a second recipe,
`packages/computer/media/Dockerfile`: the default image's base, by the same digest, and its programs, plus Node 24 from
its official tarball (each architecture's sha256 checked), Chromium (also on PATH as `chrome`), FFmpeg and FFprobe,
Noto (with CJK and colour emoji), Liberation and DejaVu fonts, and the [HyperFrames](https://github.com/heygen-com/hyperframes)
CLI at an exact version. On amd64 it also has the `chrome-headless-shell` build that CLI pins, by sha256, so a render
needs no download. The CLI's usage reports and update check are off unless a command turns them on. Nothing builds it for
you, and no agent setting picks it: build it, then name its tag in `AGENTRUN_DOCKER_IMAGE`. From the repository's root:

```sh
tag=agentrun-media:$(sha256sum packages/computer/media/Dockerfile | cut -c1-12)
docker build -t "$tag" - < packages/computer/media/Dockerfile
AGENTRUN_DOCKER_IMAGE=$tag AGENTRUN_BOXES=docker node packages/serve/dist/cli.js
```

The tag is the recipe's hash, so an edit to the recipe is a new tag, and a tag already on this machine is used as it is
(nothing is pulled). Its Debian packages come from snapshot.debian.org (over https) at one instant, and the CLI's npm
dependencies from the registry as it stood at that instant (by date, not by content), so two builds of one tag install
the same Debian packages. It is about 2.7 GB on disk. An agent that needs it says so with
[`computer.needs`](#computers), so a server on another image fails its runs in words instead of running them.

**The documents image.** For an agent that writes decks, documents and sheets, `packages/computer/documents` is the
default image plus the Python and Node libraries that write Office files (python-pptx, python-docx and openpyxl for
`python3`; pptxgenjs, docx and exceljs for `node`), pinned as its header says. The Node libraries are linked as
`/node_modules`, so a script in any folder requires or imports them. The libraries are the folder's
`documents.sh`, the one layer both builds run. Build it and name its tag in `AGENTRUN_DOCKER_IMAGE`:

```sh
tag=agentrun-documents:$(cat packages/computer/documents/Dockerfile packages/computer/documents/documents.sh | sha256sum | cut -c1-12)
docker build -t "$tag" packages/computer/documents
AGENTRUN_DOCKER_IMAGE=$tag AGENTRUN_BOXES=docker node packages/serve/dist/cli.js
```

On Daytona, `python3 packages/computer/box/build-daytona.py --documents` builds the box
image with the same layer on top as the snapshot `agentrun-documents-<hash>` (the box recipe's snapshot,
`agentrun-box-<hash>`, is unchanged); name it in `AGENTRUN_DAYTONA_SNAPSHOT`. An agent that needs them says so in
`computer.needs` (`["python-pptx", "pptxgenjs"]`), and a box without them ends its runs before any model request; on
Docker, the words name this image's build. Neither is published, and no agent setting picks one: a server's Docker image, or its
Daytona snapshot, is one for every agent.

### In the published image

The published image, `ghcr.io/parcha-ai/agentrun-server`, runs Docker sandboxes on the Docker of the host it runs on,
through that Docker's socket, as `compose.yaml` at the repository's root starts it ([in a container](#in-a-container)). The image
has the Docker client (Docker's static build of the CLI) and no daemon; `group_add` gives the image's `node` user the socket's group
(`DOCKER_GID`), so the server never runs as root.

- **The socket is root on the host.** Whatever can reach `/var/run/docker.sock` can start a privileged container and do
  anything on the host: the server, and every run's process it starts, since a run makes its own box. It is the same
  trust as a server on a host whose user is in the `docker` group. Give the server the socket only where you would give
  it root. A box never gets it.
- **A box is a container beside the server's.** It is made as on a Linux host (`--network none`, every capability dropped,
  no new privileges, the server's uid, the box limits).
- **Its files.** The daemon has none of the server's paths, only what it mounted into the server's container. At its
  start the server reads its own container's id from `/proc/self/mountinfo`, asks Docker for that container's mounts
  (`docker inspect`), and takes the named volume that holds the data directory. A run's sandbox mounts that run's folder
  from it, and the sandbox's own daemon (copied to `<volume mount>/.agentrun/computerd`, read-only), as the volume's
  subpaths (`--mount type=volume,...,volume-subpath=...`), never the rest. The run's files and the sandbox's are the same
  files, as on a host.
- **The host's own addresses.** A sandbox's egress proxy refuses the Docker host's own addresses, which the server in a
  container can't see on its interfaces. At its start it reads them once through the socket: one container on the
  host's network (`--network host`, with `host.docker.internal` added for Docker Desktop and OrbStack, whose listing is
  the VM's), from the proxy's own image, as nobody (`65534:65534`), every capability dropped, no new privileges, a
  read-only root, 64 MiB and 32 processes, removed at its exit, bounded to 60 s. To those it adds
  `AGENTRUN_DOCKER_HOST_ADDRESSES` (a comma list of IP addresses, checked at the start), for what no interface shows,
  such as a NAT'd or elastic public address. The union is in capabilities' docker entry (`host_addresses`) and the
  `event=docker_host_addresses` line. With none known under an allow-list (the read failed, nothing set), docker is
  unavailable at the start, saying so and naming the setting or `AGENTRUN_BOX_ALLOW=none`; under `none` nothing is read.
- **Any other layout** (the data directory not on a read-write named volume of the server's own container, the socket of
  another Docker than the one that runs the server, a container whose id `/proc/self/mountinfo` does not name) makes
  docker unavailable at the start, its reason in capabilities and the `event=box_paths` line: `run AgentRun in a
  container with docker compose up from compose.yaml (its named data volume is how boxes reach a run's files)`. On an
  older engine: `Docker Engine <26 can't mount a named volume's subpath: upgrade to Docker 26+`. A daemon of another
  machine makes it unavailable too, whether `DOCKER_HOST` names it or the current Docker context does (`DOCKER_CONTEXT`,
  else the saved current one, read once with `docker context inspect`): that daemon has none of this machine's paths.
  Another machine's is `ssh://`, or `tcp://` to a host that isn't loopback; `unix://`, `npipe://` (Docker Desktop on
  Windows) and `tcp://` to loopback are this machine's. An agent that
  names a Docker computer is refused at its run's start in those words, and one with no computer runs on the runner,
  with the file tools and no shell.
- On a host the server finds no container of its own and asks Docker nothing: a box binds this machine's paths and its
  proxy's directory is under `/tmp`, as before.
- **ffmpeg.** The image has an `ffmpeg` built for the screen recorder alone, which records an agent's screen where its
  computer says `record: true` ([A video of each run](#computers)): one static binary of about 6 MB that reads PNG and
  JPEG frames and writes H.264 in MP4, and nothing else. FFmpeg 9.0.2 with x264, so it is GPL, as Debian's ffmpeg is;
  the licence files are in `/usr/local/share/doc/ffmpeg`.

<a id="boxes"></a>

### Computers

An agent's computer is one setting, `computer: {kind, provider}` in its definition, set in the console under
Settings → Computers. The kind says what the agent is given, and the provider who runs it:

| Kind | What the agent gets | Providers |
|---|---|---|
| `none` | The run's folder alone: no computer, and no provider (`{"kind": "none"}`) | |
| `sandbox` | A Linux shell, with files and processes | `docker`, `daytona`, `modal`, `e2b`, `boxd`, `smolcloud`, `groundbox`, `vercel`, `sprites`, `instabox`, `northflank`, `maritime` (on a server with a public https address, which its machines dial), `freestyle` (from the box snapshot it builds in the account), `tensorlake`, `cloudflare` (through a relay Worker you deploy), `archil` (with Archil on, in an AWS region) |
| `desktop` | The computer's tools (`computer_observe`, `computer_act`, `computer_screenshot`), the computer as `codemode`'s `computer`, and a shell where its provider mounts the run's folder | `docker` (with an image that has an X server), `e2b`, `orgo`, `boxd`, `groundbox`, or [a paired computer](#a-persons-own-computer) by its id |
| `phone` | A rented Android, through the same computer tools | `phone-harness` |
| `browser` | A hosted browser (the browser tools) | `browserbase`, `kernel` |

An agent's computer is not the only way it gets a browser: every agentic run gets the `browser` tool by default,
beside its computer, a sandbox included, where the server holds a browser key, unless the agent sets `browser` to deny
([the browser is on by default](#tools)). An agent whose computer is a browser drives that one. Beside a sandbox, the browser is the tool plane's (Settings → Tools), opened by the runner on the keys the runner holds, never in the box,
and what it files (its evidence, a screenshot's `save_as`, its downloads) lands in the run's folder, which the sandbox
holds at `/workspace`, so the agent's shell and file tools read it there.

A desktop's and a phone's tools are one set over the computer's groups. With the `ui` group, `computer_observe` returns
the app window's elements as compact lines (`@e12 button "Save"`), and `computer_act` runs steps on them by ref (press,
set, click, type, key, scroll, drag, nav), each step saying its route and whether a readback verified it, and the answer
ending with the window's new state. Without it, observe is a screenshot and act's steps are raw input at its pixels.
Scripts are the host's `codemode` (no network, no keys): a known sequence of steps is one script, and it returns only
what the next decision needs. On a desktop or a phone its script has a typed `computer` object beside `tools`, whose
declarations codemode's description gives for the computer's groups (`spec/computer/computer.d.ts`, generated from
`packages/computer/src/surface/api.ts`). Every method of `computer` is a nested call of the script: observe, act and
the screenshot are the tools of those names, and the rest (apps, the shell, files, processes, raw input) is
`computer_op` (`{op, args}`), a tool bound for scripts alone. Each call is held to the run's gate and recorded on the
timeline like a tool's, and a crash rerun of the script answers a call that already ran from its record: a shell
command (`shell.run`) is held to the agent's `bash` setting, a started process to `bash_background`, a file written to
`write`, and a file read, listed or looked up to `read`, after the kind's own setting for `computer_op`. A file op needs
its tool among the agent's tools first, as the run's own file tools do: `files.write` needs `write`, and `files.read`,
`files.list` and `files.stat` need `read`. An agent not given one is refused the op whatever its setting says, on every
desktop, mounted or not. Naming a desktop does not grant its file ops. The shell's ops (`shell.run`, `processes.start`)
follow `bash`'s setting alone, not a grant. `computer_op`'s op list and the script's `computer` declarations leave out
an op held to a tool (the file ops to `read` and `write`, `shell.run` to `bash`, `processes.start` to
`bash_background`) that the gate refuses whatever its arguments: its tool not given, set to deny, or set to ask on a
server where no one can approve, or `bash`'s policy refusing it whatever its command (`processes.start` under the
read-only policy). Apps and raw input are held to no tool, so they stay in the list. Leaving `read` out
keeps no file from an agent that has the shell, paired machines included: on a desktop with exec on,
`computer.shell.run` reads and writes any file the desktop's user can, held to `bash`'s setting alone, which allows by
default. To keep files from such an agent, set `bash` to deny or turn the desktop's exec off. Input ops on a desktop
with a terminal app or a GUI file manager, and `apps.open` with a URL or a path, can do what a shell or the file ops
do, whatever `bash`'s, `read`'s or `write`'s setting. Where `write` is granted, `apps.open` can do what a shell does
even with no URL or path: an app reads its config from the user's home (computerd's `HOME`, which `write` reaches), so
the agent can write the config of an app it then opens. To deny all of that, don't grant input ops or apps on that
desktop; to deny only the input ops' reach, use an image with neither a terminal nor a file manager. A script's call of a computer tool answers the
tool's value. Codex's code mode takes no binding of ours, so a Codex run on a model Codex runs its own code mode for is offered
`computer_op` beside the computer's tools and its scripts call them as nested calls, each answering the tool's value as
JSON. A run whose `codemode` is set to deny lists them the same way, so its computer stays in reach. `computerMcp` (`src/workspace/computer-mcp.ts`) serves the same tools to an MCP
client, each answer with its value as `structuredContent`.

A desktop's or a phone's own disk is not the run's files: only the run's folder is collected, and the computer goes at
the run's end with what is on it. `computer_screenshot`'s `save_as` (a path relative to the run's folder, ending `.png`)
saves the screenshot into the run's files through the run's own file writer, on any computer; a path outside the folder
is refused in words before the computer is asked. A screenshot with `save_as` is a file written, so `write`'s setting holds
it too, after the kind's deny: the stricter decides (`write` set to deny refuses it before the computer is asked, set to
ask puts it to a person); one with no `save_as` is held to the kind's setting alone. `save_as` needs `write` among the
agent's tools: an agent not given `write` is not offered it, and the gate refuses one anyway whatever `write`'s setting
says, as a script's `computer.files.write` does. `save_as` is offered only
where the gate would let a save through: not with `write` set to deny, nor set to ask on a server where no one can
approve. On a desktop or a phone the run's folder is not mounted in (a provider that mounts none, or a desktop whose
machine runs no programs; a desktop whose agent has `exec: false` is mounted where its provider mounts), the model is
told this once in the run, as the server's note, after a due cap wrap-up; a run whose saves the
gate would refuse is told instead that screenshots can't be saved to the run's files.

A kind with no provider, a provider that does not serve the kind, or a provider whose required keys are not saved is
refused before anything starts, in words that name the fix in Settings → Computers. A Docker computer needs a Docker
daemon on this server: where none answers `docker version` (Render and most hosted services run none), Docker is not
ready and says to use a vendor's computer. The server asks again every 30 s, so a daemon that stops is seen. A daemon
started after the server is taken at the next restart, since the start's checks of Docker (its host, this server's
paths and addresses) ran without it.
`GET /v2/computers` lists each kind,
whether this server offers it now, the tools it brings, and each provider with its key names and whether each is saved
(never a value). `PUT /v2/computers/{provider}/keys` saves a provider's keys, sealed under the server's seal key, from
the owner's signed-in session only (the API token is 403), and `POST /v2/computers/{provider}/test` makes one read at
the provider with them and starts nothing. A key set in the server's environment wins over the saved one.
`GET /v2/computers/running` lists the computers up now: one row for each run still going (queued, working, paused or
waiting on its person) whose agent has a computer, with the run's id, agent, title, status and state and its `computer`
as `GET /v2/runs/{run_id}` carries it (`starting`, `ready`, or `taken_over` while its owner drives it, and a held
run's hold), newest first. The runs list carries no computer, so this is the one read for every running computer
across runs and agents; the console's Settings → Computers shows it as Running now. An agent's own computer kept
between runs is on the agent's read (`own_computer`), and a paired computer under `paired` in `GET /v2/computers`. The keys are
`DAYTONA_API_KEY` (with `DAYTONA_API_URL` and `DAYTONA_TARGET` optional), `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`,
`E2B_API_KEY` (with `AGENTRUN_E2B_DOMAIN`, `AGENTRUN_E2B_API_URL` and `AGENTRUN_E2B_TEMPLATE` optional, below),
`AGENT37_API_KEY` (with `AGENT37_SSH_KEY` optional: unset, the server makes its own SSH key on first use,
seals it in its store as every saved key under `AGENTRUN_SEAL_KEY`, and registers it on the workspace as
`agentrun-<hash>`, one key per store even when claims or servers reach first use together; without a seal key, a new
key each restart, the old one left on the workspace), `MORPH_API_KEY`, `ORGO_API_KEY`, `PHONE_HARNESS_API_KEY`,
`BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID`, `KERNEL_API_KEY`, `BOXD_API_KEY` (with `BOXD_ORG` and
`BOXD_REGION` optional), `SMOLCLOUD_API_KEY`, `GROUNDBOX_API_KEY`, `CLOUDFLARE_RELAY_URL` and `CLOUDFLARE_RELAY_TOKEN` (the relay Worker's,
`packages/computer/relays/cloudflare`), `FLY_API_TOKEN` and `FLY_APP`, `RENDER_API_KEY` and `RENDER_WORKSPACE_ID`, `VERCEL_TOKEN` with `VERCEL_TEAM_ID`
and `VERCEL_PROJECT_ID`, `SPRITES_TOKEN`, `INSTABOX_API_KEY`, `NORTHFLANK_API_TOKEN` with
`NORTHFLANK_COMPUTER_PROJECT_ID` (and `NORTHFLANK_COMPUTER_TEAM_ID` for an organisation token), `MARITIME_API_KEY`,
`FREESTYLE_API_KEY`, `TENSORLAKE_API_KEY` and `ARCHIL_API_KEY` (unset, the Archil account key saved with `PUT /v2/workspace/archil`); Docker
takes none.
`GET /v2/computers/running` lists every run still going (queued, working, paused or waiting on its person) whose agent
has a computer, newest first, each as `GET /v2/runs/{run_id}` answers it: its `computer` says the kind and provider,
the image and a sandbox's GPUs where the agent's setting names them, `starting`, `ready` or `taken_over` while its
owner drives it, and a held run's hold. The runs list carries no
computer, so this is the one read of the computers up across runs and agents; the console's Settings → Computers shows
it as Running now. An agent's own computer kept between runs is on the agent's read (`own_computer`), and a paired
computer under `paired` in `GET /v2/computers`.
The vendors bill their computers by time on their own pages: this server meters no
computer time. The older [`place`](#place) is this setting's v2 view: `{"mode": "runner"}` is kind `none`, and
`{"mode": "sandbox", "box": X}` is a sandbox on provider X. Writing either sets both.

**A Docker computer's size.** A Docker computer, a sandbox or a desktop, may use 2 CPUs' time, 4 GiB of memory with swap
included, and 1,024 processes and threads, unless the server's environment says otherwise: `AGENTRUN_BOX_CPUS` (at least
`0.01`, such as `1.5`), `AGENTRUN_BOX_MEMORY` (a size with its unit, `b`, `k`, `m` or `g`, such as `8g`: at least `6m`,
a fraction of a MiB dropped) and `AGENTRUN_BOX_PIDS` (from 1 to 4,194,304). The claim puts them on the computer's spec,
and the Docker provider runs the container with them (`--cpu-quota`, `--memory` and `--memory-swap`, `--pids-limit`).
They apply to Docker computers only: a vendor's computer (Daytona, Modal, E2B, Orgo, a phone, a hosted browser) is the
size its provider makes it, and is never given them. A value the Docker provider refuses stops the server's start, in
the provider's words.

**A Docker computer's egress connections.** A Docker computer whose network is open or a list reaches it through its
own egress proxy, which holds 64 connections open at once and answers a new one past that with 429.
`AGENTRUN_BOX_MAX_TUNNELS` sets the cap, a whole number from 1 to 256 (the proxy's 1024 open files hold two per
connection); the claim gives it to the Docker provider as `egress.maxTunnels`, which a running proxy keeps. Any other
value stops the server's start, in words naming the setting.

**What a sandbox needs.** A sandbox may list the programs its agent's work needs on the box's PATH:
`"computer": {"kind": "sandbox", "provider": "docker", "needs": ["chrome", "ffmpeg", "ffprobe", "hyperframes"]}`, 1 to
32 names (letters, digits, `.`, `_`, `+` and `-`; no path), each once. A name may also be a library the agent's code
loads: a Python package by the name pip installs it by (`python-pptx`), which the box's `python3` has installed, or a
Node package (`pptxgenjs`), which a script of the box's `node` requires (from `node_modules` of the folder the check
runs in or any folder above it, up to `/node_modules`). A scoped npm package (`@scope/name`) can't be named. It says what the box must have, never which
image it is: a Docker box's image is still `AGENTRUN_DOCKER_IMAGE`'s, and another provider's is its own. Each run's
claim asks the box it started, before the run's first model request: one `sh` with the names as its arguments, which
prints those that are neither a program `command -v` finds nor such a library, searching the folders the agent's shell searches (`/usr/local/sbin`,
`/usr/local/bin`, `/usr/sbin`, `/usr/bin`, `/sbin`, `/bin`), never a PATH the image sets. A box that lacks one, or that cannot be asked, is let go and the run ends
`failed` (`run_failed`), its words naming what is missing and what to do, on a Docker box how to give it an image that
has it:

```text
This agent's sandbox on Docker lacks chrome, ffmpeg, ffprobe, and hyperframes, which the agent needs (computer.needs),
so nothing ran. Set AGENTRUN_DOCKER_IMAGE to an image that has them and restart the server. For video (chrome, ffmpeg,
ffprobe, hyperframes), build the media image: ...
```

Nothing is installed and nothing falls back. On a vendor's sandbox the words name no server setting, since the agent's
owner may run no server: take them out of `computer.needs` and have the agent install them in its run, without root,
where npm or pip has them, or use a sandbox that has them. On a server of your own, give a vendor's sandboxes an image
that has them by its own setting (Daytona's `AGENTRUN_DAYTONA_SNAPSHOT`, E2B's `AGENTRUN_E2B_TEMPLATE`), or name one in
the agent's `computer.image` where its provider takes one. Only a sandbox takes `needs` (422 `not_allowed` on another
kind; a stored setting or a launch's computer that has them on another kind fails the run at claim in words, nothing
started); an agent without it is checked for nothing, and its revision is as before. A template states them as `needs`
beside `computer: [shell]` ([templates](templates/README.md)), and apply writes them onto the sandbox it picks, or
refuses where the shell here is no sandbox.

**A sandbox that stops answering as it starts.** A sandbox whose provider can't mount the run's folder has the folder
pushed into it at the run's first tool call that needs it. One that stops answering during that push (a call past its
time, its connection lost) is deleted, and one new sandbox is made in its place and pushed the folder from the start. The
tool call waits for it, and its command runs once, on the new one. The second one's failure ends the run. No second
sandbox is made when the first one's delete fails, the run was stopped or another runner has it, or the failure is any
other: the disk's, a refusal, or the sandbox's set-up after the push.

**A lost sandbox.** A run's sandbox can be lost mid-run: its vendor deleted it (from its own console or API), or no
longer has it. The tool call in flight when the loss is confirmed fails with code `gone`: `The computer was lost while
this call ran. The call may have run in part, and it was not run again. The next call gets a new computer. Check what was
done before you run it again. Check your files. What lay outside your folder or ran in the background is gone.` A call
that had nothing sent to the lost sandbox says instead that it did not run. Why it was lost is in the runner's log or on
the Timeline. The cut call is
never sent again, to the new sandbox or anywhere, so a command that is not safe to repeat runs at most once. Whatever it
wrote to the run's folder before the loss stays there. The run's next tool call starts a new
sandbox under the same claim and runs there, also when the lost one was kept through a park. A start that fails is
tried again at the next tool call, under the same request, and does not count. In Mode 2 the new sandbox mounts the run's folder again with a new mount
credential, and the lost one's credential is removed. The run's folder is kept; what was on the lost sandbox outside it
(its processes, `/tmp`) is gone. The timeline says `Its computer was lost; started a new one (<name>).` A claim starts
at most 2 new sandboxes. The loss after that fails the run at once, whichever call finds it with error code `computer_unavailable`, in serve's
words. A provider's failure reaches a person only as one of eight sentences (its key refused, its account out of quota
or credit, the provider not reached, the machine refused or gone, this server's computerd build missing, this server's
parts on different releases, the computer not ready in time, anything else), each saying what to do, and each but the build's,
the releases' and the one not ready naming the provider (the build is this server's: the provider's code `no_daemon` says so, and its log line says how to build
or reinstall it; a daemon whose sha256 is not this release's is code `daemon_mismatch`, said as no retry helps until
the parts run one release, its log line with both sha256s); the provider's own words go to one runner log line, `run <id> <site>: <class>: <words>`, secrets cut. A provider error that does not show the sandbox gone (a 5xx, a timeout, its read of the machine failing) starts
nothing. A desktop, a phone, a paired computer and an agent's own computer are never started again this way.

**A sandbox whose connection was cut.** A dead connection is not a lost sandbox: a restart of the server closes the
connection of every machine that dials it, and a network can drop one, while the machine runs on. So the run connects to
the same sandbox again, for up to 90 s from when it found the connection dead, and goes on there with its files and
programs. The tool call that was running answers with code `gone` that the connection was cut while it ran and that it
was not run again; it is never sent twice. A call made meanwhile waits, runs once the sandbox is back, and keeps its
whole time limit. All of the run's calls share the one wait, and a stop ends it. The run's timeline says that it waits,
and how that ended. The same sandbox is used again only when its provider still reads it as this run's, its folder reads
back as before and the machine has not started again meanwhile. It is lost at once when its provider no longer has it or says it
failed or stopped, and after the 90 s otherwise: it is deleted, and the next tool call starts a new one as above. One
that is no longer this run's, or that another run holds, is left alone and never deleted. A sandbox that holds a copy of
the run's folder may lose what was written since the last copy, and the words of the loss say so. While the sandbox does not answer, its time is not charged: it
is charged once, as before, when it comes back, and only up to its last answer when it does not. That time still counts
against the run's spending limit. At the run's end a dead connection is tried again within the last copy's own time, so the
files are copied before the sandbox is deleted. Each try is one line on the runner's log (`computer_reconnect`), which for a phone says which end broke
(`ended`): `connection`, the way to the phone, or `program`, the driver on a phone still there, and what turned the try away
(`refusal`): the `connection`, an adb server that never listed the phone as a `device`, or its `locked` unlock code. This holds while
the same runner has the run: a run that another runner takes over starts a new sandbox, as before.
A desktop that runs commands is waited for the same way. A click or a key press that was on its way when the connection
was cut is not sent again, and its answer says that it is not known whether it happened; one made during the wait is not
sent either: the answer says that the desktop is back and to look at the screen first. A desktop that does not come back is deleted
and no new one starts: each later call of it says so, and the run goes on.
A phone is waited for as a desktop is: the same phone, its apps as they were, or none. A phone's time ends at its last
answer when it does not come back. When its adb address refuses three tries in a row while its provider has it ready, its
adb access is turned off and on once, inside the same 90 s (`computer_line_renewed` on the log says how that ended: `on`,
`none` or `failed`), and nothing runs on it before it reads as the same phone, not started again. A phone that owes an
answer and sends nothing for 15 s is asked once for a sign of life; one that gives none within 15 s is connected to
again the same way. While a phone held for its owner is waited for, its owner's calls answer `timeout`, and
`gone` only once it is lost, so nobody lets go of a phone that may come back.

**A one-phone plan.** Set `PHONE_HARNESS_SESSION_LIMIT=1` on the server if the account can run one phone at a time.
While the server's ledger has a live or pending session, `computers_providers` skips that provider and
`computers_start` explains that the phone is in use. Leave the setting unset for larger plans. The provider
decides concurrent starts and sessions outside this server. Its one-session refusal gives the same explanation.
The router shows the phone's list price even without a speed measurement. This does not change run metering.

**A phone's apps.** A phone has its stock apps. To give every phone more, the operator names APK files on the machine
that drives the phones (the server's, or its runner's) in that machine's environment, each pinned by its sha256:
`PHONE_HARNESS_APKS=/opt/apks/wikipedia.apk@sha256:<64 hex digits>`, a comma list. Only the operator sets it: no agent
setting, API or Settings page names an APK, and the server downloads nothing. Each phone installs them
(`pm install -r`) before the agent starts on it. A file that is not there, or whose bytes are not its pin, refuses the
claim in words before a phone is rented; a value that is not such a list refuses every phone, naming the entry.

**GPUs.** A sandbox may ask for GPUs: `computer: {"kind": "sandbox", "provider": "daytona", "gpu": {"type": "H100",
"count": 1}}`. `GET /v2/computers` shows each sandbox provider's `gpu`: the types it gives, by the vendor's own names, the
most one computer gets, and where a GPU computer differs from its others. A provider whose GPU computers cannot hold
this server's run folder says why there. The save checks the shape, and only a sandbox takes one. The run's start (409)
and the claim refuse a type or a count the provider does not give, in the computer package's `checkGpu` words, and the
computer is made with the GPUs asked.

- **Daytona** gives one `H100`, the GPU of its GPU snapshot `daytona-gpu` (the computer package's `DAYTONA_GPU`:
  `types: ["H100"]`, `max: 1`); another type or count needs a snapshot of its own, so it is refused. A GPU sandbox is
  made from that snapshot, with its 16 vCPUs, 100 GiB of memory and 400 GiB of disk, in region `earth`. Stopping it
  deletes it: it has no pause and no snapshot, so nothing on it outlives the run. A Daytona GPU may be preempted, so a
  run on one can be cut short. The Daytona org needs GPU credits. A Daytona GPU sandbox takes no Archil mount (its
  GPU host gives no `/dev/fuse`), so it can't hold the run's folder: Mode 2 refuses it, and in Mode 1 a sandbox runs
  on Docker only, so a Daytona GPU sandbox runs on neither mode's server today.
- **Modal** declares its GPUs, but a Modal GPU sandbox runs on gVisor, and the Archil mount the run's folder needs is not
  proven there. So this server refuses a Modal sandbox with a `gpu` for now. A Modal GPU is also preemptible.

**An agent's own computer.** `computer: {"kind": "desktop", "provider": "orgo", "persistent": true}` gives the agent
one computer that it keeps between runs, instead of a fresh one for each run:

- Its first run makes it. Each run's end detaches it rather than deleting it (an Orgo Linux desktop is suspended, with
  its memory and disk). The agent's next run attaches it again, with what was on it.
- The run's timeline says which happened. If the computer was deleted outside this server, the next run makes a new
  one and says so.
- One run at a time. A run that finds the computer held by another run that is still going is refused at its start,
  naming that run.
- Only where the provider keeps one for the kind and image (`GET /v2/computers`: the provider's `persistent`); anything
  else is 422. A computer that mounts the run's folder can't be kept, so a persistent computer never mounts it.
- `GET /v2/agents/{agent_id}` shows it as `own_computer`: its provider, id and name, and whether a run holds it, it is
  detached, or it is being deleted.
- Archiving the agent, turning `persistent` off, or moving the setting to another provider or image deletes it.
- The computer is owned by this server's id (kept in its store) and the agent's id, so two servers on one vendor
  account never take each other's. The janitor deletes an agent's computer only once its agent no longer wants it.

**A video of each run.** `computer: {"kind": "desktop", "provider": "e2b", "record": true}` records the computer's
screen during each of the agent's runs. Off by default; a desktop, a phone or a browser (a sandbox is 422). A browser's is
each session's page, one file per session (its computer), from the live view's own screencast of it, which the viewer
shares: frames come as the page changes. `GET /v2/computers` says per kind whether its runs can record here, in
`record` (`{"available": false, "why": "..."}` for a sandbox, for no computer, and for every kind on a server with no
`ffmpeg` on its PATH), and the console's Recording switch reads it.

- **It shows everything on the screen.** That includes what a person types while they have taken over the computer, and
  any password, key or private page shown on it. Pixels can't be redacted. Turn it on only for an agent whose screen
  you would be fine to keep and share.
- **What it records.** The screen while the run holds its computer: from the claim's attach until the computer's
  release or the run's end. A parked run's recording pauses and goes on in a new file when the run resumes. At most 10
  frames a second, 1280 pixels on the long side, no sound, H.264 in fragmented MP4, so a file cut short still plays.
  Each frame is stamped with the time it came, so the video plays at the screen's own pace. The recorder watches the screen on a connection of its own, so it
  records with no viewer open, and it never holds up the live view or the agent: a frame that comes while the encoder is
  still busy replaces the one waiting.
- **Where it goes.** `recordings/<computer>.mp4` in the run's folder on the machine that runs it
  (`<data>/disk/agents/<agent>/runs/<run>/recordings`, beside the run's `work/` folder, never in it, so the agent can't
  read or change it). It is kept with the run's files. A phone whose frames change from PNG to JPEG, and a resumed run,
  go on in `<computer>-2.mp4` and so on.
- **Reading it.** The run read (`GET /v2/runs/{run_id}`) lists them in `recordings`: each one's `path`, `computer`,
  `seconds`, `bytes` and whether it is `finished` (false while it is still being written; every file is finished a few
  seconds after the run ends, once its encoder has let go of it). A recording reaches the disk as it is made, a
  fragment every 2 seconds or so. `GET /v2/runs/{run_id}/files/recordings/<computer>.mp4` serves one as `video/mp4`, read-only, to
  whoever may read the run's other files, with byte ranges (`206`) so a `<video>` can seek, and `?download=1` for an
  attachment. One still being written is served as it stands: it plays up to its last whole fragment. The console's
  Screen tab says "Recording" while one is written and offers Export once it is finished. The server reads the folder
  on its own machine, where the runner beside it recorded. A folder the agent makes named `recordings` at the root of
  its `work/` is neither listed nor served: that path is its recordings. What the video can show is said above.
- **Its caps.** 500 MB across a run's files, a resumed run's included, and 2 hours of recording from its start or the
  run's resume, whichever comes first. At a cap the recording stops, and the run's timeline says so. So does an encoder that stops by itself (a crash, a full disk) or a screen that stops
  answering. The run itself never fails because of its recording.
- **It needs ffmpeg** on the server's `PATH` (the published image has it). A server without it refuses `record: true`
  when the agent is saved, with 422 `not_allowed` naming the fix.

#### A computer held for you

Your code or coding agent can get a computer of its own, with no agent on it: a sandbox, a desktop or a phone from the
best provider whose keys this server has. The routes are this server's own (`heldcomputers/1`, tag `computers`), and
the [MCP endpoint](#for-coding-agents)'s computer tools and the CLI's `agentrun computers` call them.

```sh
agentrun computers providers --kind sandbox
agentrun computers start --kind sandbox --idempotency-key job-42
agentrun computers call "$ID" --body '{"method":"exec.run","params":{"argv":["sh","-c","uname -a"],"timeoutMs":10000}}'
agentrun computers exec "$ID" --body '{"argv":["sh","-c","python train.py > train.log 2>&1"]}'
agentrun computers release "$ID"
```

- **Pick.** `GET /v2/computers/providers?kind=sandbox` ranks the providers that can give a held computer here (keys
  saved, daemon or program here, the network it needs), by their measured boot time and round trip (`prefer=fast`, the default) or price (`prefer=cheap`), and says why each
  other one is skipped: a key not saved, a need it does not give, no conformance pass in 14 days. Say what the computer
  needs, never a vendor: `image`, `gpu_type` with `gpu_count`, and `isolation` (container < gvisor < microvm = vm <
  machine) pick only among the providers whose declared configuration gives them. With no keys saved there are no
  picks. An owner sees the missing key. A workspace caller sees which providers are available.
- **Size.** A sandbox or a desktop takes a size: `size` (one of a provider's sizes by name) or `cpus` and `memory_gb`
  (at least that much, with `gpu_type` too). Each pick lists its catalog (`sizes`: the `range` it sizes each computer
  in, its named `types`, its `gpus` with what comes with one GPU, or why it takes no size) and the `size` it gives. A
  range gives exactly what is asked, named sizes the smallest that holds it, and a provider that can't is skipped saying
  why. `GET /v2/computers/providers?kind=sandbox&cpus=8&memory_gb=16` lists the providers that give 8 CPUs and 16 GB.
- **Live capacity.** Try `GET /v2/computers/providers?kind=sandbox&live=true&gpu_type=H100&gpu_count=1`
  or `computers_providers` with `live: true`. Ordinary discovery reads no vendor capacity.
  Eligible picks and skips include `availability` with a source, evidence, read time and rows.
  A row with `startable: false` describes a vendor shape this adapter cannot launch. Ordered
  starts skip it. An omitted flag means the shape is supported.
  Only `vendor` observations with `capacity` evidence describe current supply. A declared shape,
  catalog or quota supplies no stock information. Empty regions mean none observed, null means
  unknown. Reads run in parallel with 2.5 seconds per vendor and 3 seconds overall. A failed or
  expired check leaves other results intact. A successful check reserves nothing.
- **GPU preferences.** Pass one GPU request or an ordered list to `needs.gpu` on a held start
  (the `gpu` argument of `computers_start`). For example, `[{"type":"H100","count":8},{"type":"H100","count":1}]`
  tries eight first. A list checks capacity again for this start, skipping failed checks and
  shapes with no capacity. Providers without live checks stay eligible from their declarations.
  Within each choice the usual provider ranking applies with any observed prices. Unsupported choices and
  duplicates make no extra run. A named provider stays fixed, as does the home of a volume.
  Retry the same list in the same order with the same key. The order and matching providers must fit
  the saved run labels (256 characters each). Each attempted run requests just one
  shape. A refusal includes the capacity details the providers returned. The overall start deadline
  and the computer's lifetime cap still apply across all choices.
- **Start.** `POST /v2/computers/held` with `{kind, needs?: {gpu, image, isolation, size, cpus, memory_gb}, provider?, prefer?, region?,
  hold_minutes?, wait?, name?, limits?: {max_seconds}}` tries up to three providers per GPU choice in order. A provider at capacity, or whose computer is
  not up in 90 s, has its run let go and the next is tried, and `tried` says what came of each. A let-go run whose end
  is not seen stops the start there (409 `computer_cleanup_unconfirmed`, with its id to `DELETE`). No provider left is
  409 `computer_unavailable`, with what it skipped or tried, and so is a start whose computer is not up 375 s after it
  began: no other provider is tried after that. The answer is 201 once the computer is up: its `id`, the
  provider, `until` (when it is let go if no call comes), its starting image (including a provider default), its GPUs, and why it was
  picked. With `wait: false` it is 202 at once, and each `GET /v2/computers/held/{id}` moves the start on, 202 while
  it starts and 200 once it is up. An `Idempotency-Key` makes a retry answer the same computer and start none, two
  sent at once too; a retry that asks another computer is 409 `idempotency_mismatch`, and once that computer is let go
  the key starts none. One start can take minutes (90 s for each provider tried), so the TypeScript client's
  `computers.start` waits by reading: it sends `wait: false` and reads the start every second until the computer is up,
  and no request outlives its timeout.
- **Use.** `POST /v2/computers/held/{id}/call` sends one [computer protocol](../../spec/computer) call, answered as
  `POST /v2/runs/{id}/computer/call` answers it; each call holds the computer for its minutes again.
  `GET /v2/computers/held` lists the ones still held and the ones let go in the last day (`state: "ended"`, with
  `ended_by`: `release`, `cancel` for a `POST /v2/runs/{id}/cancel` of its run, `expired`, `idle` or `lost`), so a client
  that lost its ids finds what ran; `?name=` lists one name's.
- **Name and bound it.** `name` (64 characters at most) labels the computer on every answer and in the list.
  The server sets a maximum lifetime of 24 hours by default. Operators can set `AGENTRUN_HELD_MAX_SECONDS` to a
  whole number from 1 to 604800 before starting the server. A caller can shorten the lifetime with
  `limits.max_seconds` (`max_seconds` on `computers_start`). A longer request returns 422.
  The start, read and list answers show the effective `limits.max_seconds` and the fixed deadline `expires_at`.
  Time starts with the first attempt. Retries, calls and running processes never move that deadline.
  The idle deadline `until` can come sooner. At expiry the runner releases the computer (`ended_by: "expired"`),
  kills running commands and keeps their ends (`ended_by: "cap"`). A late call or `/exec` returns 409
  `computer_not_live`. A start still pending at expiry returns 409 `computer_unavailable` with
  `ended_by: "expired"` in its details. No money cap applies to a held computer. Every answer, `GET` and the
  list say its `age_s` and `gpu_seconds` (seconds from its provider's create to its delete, or to now while held,
  times its GPUs): live while it is held, final once it is gone.
- **Run long.** `POST /v2/computers/held/{id}/exec` with `{argv, cwd?, env?}` starts a command in the background
  (`process.start`, sent as the owner's call) and answers at once: `{id, process_id, pid}`. The computer stays held
  while it runs and for `hold_minutes` after it ends, with no call needed, up to its lifetime (24 hours at most).
  Follow it with `/call`: `process.wait {id, timeoutMs}`, `process.read {id, stream, offset}`, `process.signal`, or
  read it with `GET /v2/computers/held/{id}/exec/{process_id}` (`running`, then its `exit_code`, `signal`, `ended_by`
  and each stream's last 24 KiB, base64, each stream's `encoding` saying so). A read that finds it ended keeps that end,
  and `kept_until` says until when it is read (a day). A body field not right is 422 naming it, and nothing starts; the computer's refusal is
  424 `upstream_failed` in its words.
- **Push code.** `POST /v2/computers/held/{id}/push?to=/home/user/app` with a tar (gzip or not) as the body unpacks it
  into `to` through the computer's `tar.push` (`curl --data-binary @code.tar.gz`). `ignore` leaves names out
  (`node_modules,*.pyc`). It answers `files_hash`, a sha256 over the paths, permission bits and bytes pushed (never
  times or the archive's order), and a push whose hash is the last one's into the same folder answers
  `unchanged: true` with nothing sent (`force=true` sends it anyway). A push that failed part way leaves no hash, and a
  second push into a folder while one is in flight is 409 `push_busy` (retryable). A push adds and replaces; it deletes
  nothing.
- **Named volumes.** A sandbox start's `needs.volumes` (`{"/data": "my-cache"}`) mounts named volumes that outlive the
  computer, made where missing: Modal Volumes (v2). Only providers that keep them are picks, the
  first alone is tried, and a name a start here used before pins the start to its provider. `GET /v2/computers/volumes`
  lists them with the computers that mount each; `DELETE /v2/computers/volumes/{name}` deletes one and its files on its
  provider, 409 `volume_in_use` while a computer not ended mounts it, 409 `volume_busy` (retryable) while a start
  naming it is on its way; a start that names it while it is being deleted is `volume_busy` too. A name is its
  owner's: an agent's computer in a workspace (`AgentRun-Workspace`) mounts that workspace's volume of the name, and one
  of no workspace (an agent in none, a held computer) the server's own, so the same name in two workspaces is two
  volumes. At the provider each is named `ar-<owner tag>-<name>`, the tag a hash of the owner (never a workspace's name),
  the name whole: so a name is 47 characters at most (a longer one is 422 `input_invalid`), and no two share a volume.
- **Let go.** `DELETE /v2/computers/held/{id}` lets it go and answers once its run ended (`run_status: "cancelled"`).
  It keeps the end of each command started through `/exec` or `process.start`, killing any still running.
  Each entry in `processes` includes `argv`, `started_at` in milliseconds since the epoch and the exit details
  (`ended_by` is `itself` or `release`). `GET /v2/computers/held/{id}/exec/{process_id}` reads that end for a
  day after the computer is gone. An `/exec` that starts as the release begins is refused (409 `computer_not_live`) and
  its process killed, so every command an `/exec` answered is one the release read, across servers sharing a store.
  The id of a start still coming up (the one a 202 answered) lets the whole start go: the provider's run it is on now
  is let go, and no other provider is tried, by this server or another reading the same start.
  One nobody lets go goes once no call came for `hold_minutes` (30 by default, 120 at most) and no process its owner
  started with `process.start` still runs ([a long command keeps its computer](#for-coding-agents)), or at its
  `limits.max_seconds`, and the janitor ends any past its deadline. Either way the hold reads each command its owner
  started before it lets the computer go and keeps its end, as a release does (`ended_by` `idle` or `cap`); one whose
  end it could not read within 30 s is kept `unread`, killed with the computer, the others as read.

A held computer is a run of this server's (an inline run with `hold: true` and no agent, labelled
`agentrun.mcp: computer`; its `computer.held.agent` reads `false`, and `POST /v2/runs/{id}/start` on it is 409
`agent_not_runnable`), so the token is checked on every route, its provider bills your account while it is held, and
no cap ends it: a start with `max_cost_usd` is 422 `not_allowed` at it, since a run's cap stops it at its next model
request and a held computer's run has no agent. The `/held/{id}` routes answer 404 for any run they did not start. It mounts no run folder,
on any provider and in either mode, Docker included: nothing of this server or the run's disk is in it, bytes go in
and out through its calls alone, and `GET /v2/runs/{id}/files` lists none. So any sandbox, desktop or phone whose keys
(and daemon) are ready here serves one: a Modal, Daytona or E2B sandbox, GPUs too, on a server whose run folders are on
its own disk, and on one with Archil without an Archil mount. An agent's run, `POST /v2/runs` with `hold: true`
included, keeps the folder rule, which Settings → Computers' `ready` describes.

#### Operator accounts for workspace computers

The operator sets `AGENTRUN_WORKSPACE_HELD_PROVIDERS` on the API server. The list is read once at startup.
With the setting absent or empty, workspace requests have no cloud providers. For example, replace the placeholders
in `sandbox:provider-a,provider-b;desktop:provider-b` with registered provider IDs. Use one group per kind with no
spaces: `sandbox`, `desktop` and `phone` (`phone:phone-harness`, whose network is open and cannot be closed). A browser
is never offered. Unknown providers, local machines, unsupported kinds and duplicate entries prevent startup. Enabling
a provider for one kind grants no access to another kind. Unscoped requests keep their usual choices.

Supply the operator's credentials on the server and runner. Workspace callers cannot save or test their own keys.
Check `GET /v2/computers/providers` for the current offers and the effects of size, image, GPU and isolation requests.
A provider named explicitly on a start goes through the same workspace readiness check. Each account needs a
dedicated project where applicable, and its templates and snapshots must match the advertised resources.

For a region-specific account without disk mode, set `AGENTRUN_COMPUTER_ARCHIL_REGION` on the server and runner to
the account key's region, for example `aws-us-east-1`. A configured disk region takes precedence. A region without
serverless exec offers no sandbox.

The stored run owns the computer. Each workspace's requests see only its own holds, calls, port opens and named
volumes. The runner attaches the workspace's opaque tag as `agentrun.workspace` alongside the run, server, start
and epoch labels at the provider boundary. Some providers retain only a hash or a subset of labels. Authorization
always comes from the run row. A named volume also has that owner's tag in its provider name.
The `region` query is a routing preference. Verify placement and usage units with each operator account before
offering a placement guarantee or enabling paid access.

A workspace backend can look up a held computer by the `Idempotency-Key` its start was sent with:
`GET /v2/computers/held?lookup_only=<URL-encoded key>`, with that one query parameter. Use an opaque key, because query
strings can appear in logs. It answers one of four ways.

| Answer | Meaning |
|---|---|
| 200 with `id` (and an empty `computers`) | The first run made under the key, running or ended. `DELETE /v2/computers/held/{id}` lets the whole start go. |
| 404 `not_found` with `details.reason` `no_start_under_key` | No run was made under the key in the caller's workspace. Another workspace's key gets the same answer. |
| 404 `not_found` with `details.reason` `run_deleted` | The first computer started under the key has had its run deleted since. `details.id` is that run, also when the key was used again later. |
| 409 `idempotency_in_progress` | A start under the key is at work. Ask again. |

The lookup starts nothing and moves no start on. A start still choosing its provider can also answer 404, so ask again
once the longest start has passed before reading a 404 as final. A server from before this parameter ignores it and
answers the list, which has no `id`.

#### A person's own computer

A computer of your own (a laptop, a desktop, a phone) can be an agent's computer. A driver on it dials this server and
holds the connection open, so the computer needs no open port and this server needs no address of its
([spec/computer/attach.md](../../spec/computer/attach.md)). This server knows no OS: a paired computer is what its
driver's hello says it is (its kind, os, device, screen, capability groups and features), and a driver on any OS that
passes the binding's conformance cases (below) needs no change here.

- **Pair it.** Settings → Computers → Pair a computer shows a code, such as `K7PD-W3QX` (`POST /v2/computers/pairings`),
  and this server's address. The code pairs one computer, once, within 10 minutes. Type both into the driver: it trades
  the code for its own token (`POST /v2/computers/pair`, which takes no token of this server's) and keeps that token in
  the OS's keychain. This server keeps only the token's SHA-256. A wrong, used or expired code is a 404, and each source
  address gets 10 tries a minute.
- **It attaches.** The driver dials `GET /v2/computers/attach`, a WebSocket with its token and the subprotocol
  `agentrun.computer.0.2`, and dials again when the connection drops. `GET /v2/computers` lists it under `paired` as its
  hello says, online or offline, with the run that holds it and the time that hold ends by, and as a provider, named by
  its name and os, of each kind its hello serves (`desktop`, `phone`), ready while it is online.
- **An agent uses it.** `computer: {"kind": "desktop", "provider": "cmp-8f2k3jq7m4xw9tnb"}` names it by its id. A run
  claims it at its start (one run at a time: another is refused while one holds it) and releases it at its end, or at
  its lifetime, released or not; it is never made, stopped or deleted. A run of an agent whose computer is offline is
  refused at its start, saying to open its driver. A run uses what the hello's groups and features allow.
- **Remove it.** Remove on its row (`DELETE /v2/computers/{computer_id}`) ends its token and closes its connection; a
  run holding it loses it. Pairing it again gives it a new id.
- **One process, or a relay.** A computer's connection lands on the server process it dials. A run of the runner
  beside the server (`agentrun-serve start`, the default) uses it there. A runner started apart (`agentrun-serve
  runner`, beside a server started with `--no-runner`; the image's default command) uses it through the server's relay
  when it knows the server's public address, `AGENTRUN_PUBLIC_URL`: its run's claim routes the computer's next dial to
  that runner, and its release routes it back (above). One that does not refuses a paired computer at the claim,
  naming both fixes. Such a server says it sooner: while no runner relays, its pairing code, the pair answer and each
  paired computer carry `runs_refused`, which the console shows with the code and on the computer's row. Give the
  runner `AGENTRUN_PUBLIC_URL`, or give the image the server's options alone (`--data /data --listen 0.0.0.0 --port
  7340 --drain-timeout 6s`) to keep the runner in the server's process. A second server on one store is already
  refused by the store's owner lock, on SQLite and Postgres alike.
- **Conformance.** `node dist/attach-conformance-cli.js [--port 7392] [--listen 127.0.0.1]` runs the binding's cases
  against whatever driver pairs with the code it prints: pair, a wrong or used code, ping, a quiet minute, a redial
  after each close it must redial after (4408, 1000, 1001, 4409) and after a drop, a binary frame (1003), a frame over
  1 MiB (1009), a second socket with the same token (4409 to the older), and revoke (4401, no redial). It runs a store
  of its own in a scratch directory, prints PASS or FAIL for each case, and exits 0 when all pass; it takes about five
  minutes. The revoke case leaves the driver unpaired. Serve's tests run the same cases against a test driver.

**Where the run's folder lives.** A server keeps its runs' folders in one of two modes:

- **Mode 1** (the default): on this server's own disk. Only a provider that binds a folder of this machine can hold
  it, so a sandbox runs on Docker only; a Daytona, Modal, E2B or Agent37 sandbox is refused ("Mode 1 runs a sandbox only on
  Docker").
- **Mode 2**: on Archil disks. `PUT /v2/workspace/archil` turns it on with the account key, `ARCHIL_API_KEY`, and its
  region (and an exec image pinned by digest, if you want one other than serve's default). For a region serve knows
  (`aws-us-east-1`, `aws-us-west-2`, `aws-eu-west-1` and `gcp-us-central1`, the regions Archil's SDK names; `GET` lists
  them in `regions`), the S3 URL is the region's (`https://s3.green.us-east-1.aws.prod.archil.com` for `aws-us-east-1`)
  and `s3Url` may be left out; one given is used instead, and `GET` says which in `s3UrlFrom`. Any other region needs
  its `s3Url`;
  `DELETE` turns it off. The default exec image is Docker's `buildpack-deps:trixie-scm` pinned by digest (git 2.47),
  because Archil's own has git 2.34 and a read-only bash policy runs git only at 2.43 or later. An image you name needs
  git 2.43 for that too, and GNU coreutils and perl, as Debian-family images have. A Modal, E2B or Agent37 sandbox
  mounts the run's folder from its disk, which needs Archil's image in your own vendor account. Agent37 puts it there
  itself: its descriptor says `prepareImage`, so a run's first claim registers our public box image as a template of the
  key's workspace (`agentrun-box-<recipe hash>`) and waits once, saying it is pulling. Its sandbox and desktop are
  ready once the keys work. Modal's descriptor says `prepareImage` too, and it answers our public box image by its
  registry tag, which Modal pulls at a computer's first create in a workspace, so a Modal sandbox is ready once the keys
  work. E2B's says `prepareImage` as well, and it answers our public box template by name
  (`<publisher>/agentrun-archil-<recipe hash>`, which the release builds and makes public), with no call, so an E2B
  sandbox and desktop are ready once the key works; the desktop mounts the folder too (it has files and exec). Docker's
  sandbox is refused, since it cannot mount the disk. Daytona's is refused on Daytona's hosted cloud, where Archil's
  client hangs on its sandboxes. On a self-hosted Daytona target whose sandboxes reach Archil through an Archil egress
  relay, save the relay's address as `DAYTONA_ARCHIL_EGRESS` (Settings → Computers, beside `DAYTONA_API_KEY`) and name
  a snapshot of `box/Dockerfile` in `AGENTRUN_DAYTONA_SNAPSHOT` (below): the Daytona sandbox then mounts the run's
  folder and is ready. With the relay but no snapshot named, it is refused, saying to name one. A boxd sandbox takes no
  mount yet, so it is refused in both modes; a boxd desktop runs in either. Which folder a provider's computer holds on
  this server now is on its row in `GET /v2/computers`, by the rule a run's claim picks it by: `folder` is `archil`
  (mounted from the disk), `sync` (a synced folder the runner keeps on the disk), `bind` (Mode 1's folder of this
  machine) or null (none).

  The PUT is a secret write, so it takes the owner's signed-in session. A server with none to give it (API only, or
  `AGENTRUN_ACCOUNTS=0` reached beyond loopback) is set where it is started instead: `AGENTRUN_ARCHIL_REGION`,
  `AGENTRUN_ARCHIL_S3_URL` for a region serve doesn't know (or to use another endpoint than a known region's), and
  `AGENTRUN_ARCHIL_IMAGE` for a pinned exec image, with the account key in `ARCHIL_API_KEY`. Each agent's disk is then
  made on its first run, as with saved settings:

  ```sh
  AGENTRUN_ARCHIL_REGION=aws-us-east-1 ARCHIL_API_KEY=... node packages/serve/dist/cli.js
  ```

  Each value is checked as the PUT checks it. A variable set without the region, no S3 URL for a region serve doesn't
  know, or a value the PUT would refuse, stops the start, in words naming each variable. Set, they win over saved settings, as `ARCHIL_API_KEY` wins over a
  saved key, and nothing is written to the store: `GET /v2/workspace/archil` says `source: "env"` (saved ones say
  `"console"`), and `PUT` and `DELETE` are `409 key_set_by_server`, since they are changed where the server is started.
  Unset, the saved settings, if any, hold again. A runner started on its own (`agentrun-serve runner`) reads them from its
  own environment, as it reads `ARCHIL_API_KEY`, so give it the same values.

**Additional Archil accounts.** The settings above select the default account. To give the server and its runners
another account, set `ARCHIL_API_KEY_<REGION>` on each of them. Use a region listed by `GET /v2/workspace/archil`,
in uppercase with dashes changed to underscores. For example, a server with `AGENTRUN_ARCHIL_REGION=gcp-us-central1`
uses `ARCHIL_API_KEY` there and `ARCHIL_API_KEY_AWS_US_EAST_1` in `aws-us-east-1`. Each additional account uses its
region's control plane and S3 endpoint and the server's pinned exec image. Additional accounts require their own
environment keys. A missing regional key stops the operation. The default key is used only in the default region.
Additional keys alone keep Mode 1 folders local. With placement or a regional key configured, parked boxes
and pending mount revocations record their region. In both modes, the janitor checks every configured
account that supports boxes, including a previous stand-alone region where a runner stopped before
parking its box. With neither setting, these records and their keys keep the single-account format.
The workspace Archil settings API still manages the default account.

**Disk placement.** Set `AGENTRUN_ARCHIL_PLACEMENT` on the server and its runners to choose a region for new disks.
For example, `workspace=aws-us-east-1` puts new workspace disks in that region. New agent disks use the default
region unless you add an `agent=` rule, as in `workspace=aws-us-east-1,agent=aws-us-west-2`.
Each kind may appear once. Unknown kinds or regions and malformed rules stop startup. The parser also accepts
`user` and `team` for future use. Serve currently creates only workspace and agent disks under these rules.

Placement is off by default. With neither a rule nor a regional key, new disk rows and run pins keep their
original format, the janitor skips unused disk cleanup, and deleting a run that names a disk also removes
its agent's legacy learning files there. With a rule or a regional key, deleting a run on a workspace disk
removes only that run's folder. Use the same configuration on all servers and runners sharing a store.

Removing a rule changes where new disks are created. Serve still uses the recorded region of each existing
disk. Keep its regional key available for access and for the janitor to finish outstanding disk deletions.

With placement enabled, the first creation records the disk's region and scope. A retry uses that region even if the rule changes.
Existing disks stay in place. Older records without a region use the default region, with no migration.
With a placement rule configured, `GET /v2/workspace/disk` and `POST /v2/workspace/disk` return that
region in `workspace_disk.region`. Without a placement rule, the field is absent.
If two accounts race to create the first disk, the losing caller removes its disk only when the IDs differ.
This includes a disk found by name on retry after an interrupted creation.
If the IDs match but the regions disagree, Serve reports a conflict and keeps the disk. If Archil doesn't
confirm removal, Serve records the disk's scope at `archil.unused-disk.<region>.<disk-id>`. The janitor retries
in that region only while the scope names a different disk. It clears the record when Archil confirms the disk
is gone or the scope now names that disk. A workspace launch binding or a run that named the disk
(even a purged run) cancels both immediate cleanup and janitor retries.
If the owner row is missing, the janitor warns once per record and leaves the disk in place. When the
cleanup record is seven days old and the owner row is missing, the janitor logs that it dropped the record.
If the owner row names the disk when deletion finishes, Serve logs `archil_published_disk_deleted` at
error level with the disk ID and region. If Serve cannot read the row after deletion it logs
`archil_disk_delete_check_failed` with the same fields.
Keep the key for each region with disks in use. Uploads always use the default account and files copied into a run
use the destination disk's account. A caller-supplied disk id that Serve does not manage uses the default account.

Placement leaves Mode 1 panes unchanged. In Mode 2 with a `workspace` placement rule, call
`POST /v2/workspace/disk` and wait for `workspace_disk.pending` to be
`false` before starting a pane. A missing or pending workspace disk blocks the pane at launch and again at claim.
Without that rule, a pane can still use its agent's disk if the workspace has no ready disk.
With placement and panes enabled, `GET /v2/agents/{agent_id}` checks whether the agent's Archil
sandbox can run in the workspace disk's region when it cannot run on the agent's disk. It uses the
recorded region even while the disk is pending, or the placement rule before the disk exists.
If the sandbox can run there, `run_blockers` omits that computer refusal. The `warnings` returned
when creating or editing an agent or applying a template use the same check. A pane still needs the
required disk to be ready. A run without a pane or an explicit disk still checks the agent's disk.
When a placement rule or regional key is set, Serve records the region checked for the pane's computer
at launch, even if its agent has no disk or only an older disk ID. If the workspace disk becomes ready
later, the runner can use it in that region even if the default has since changed. For a different region
or an older launch with no recorded region, start a new pane so Serve can check the computer there.
An expired claim cannot change the run's disk pin.

The disk's region determines where the runner reads files, mints the mount credential and runs Archil commands.
An AWS workspace disk supports an Archil box and the pane's repository mirror even when the server defaults to
GCP. A GCP disk has neither serverless exec nor an Archil box, even when the server defaults to AWS.

Keep the regional key available until all boxes and mount credentials there have been cleaned up. A parked
computer records its region. The janitor can end it and revoke its mount even after its disk record is removed.
If a run resumes in a different region, it starts a fresh box and releases the old one in the original account.
If the old box is still parked when the run ends, Serve checks both accounts. For a stand-alone box or a disk
without a recorded region, Serve checks the current default as well as the old box's region. It can remove
the new box even when the old account's key is missing.
Keep the original region's key in its regional environment variable when changing the default or stand-alone
box region. If that key is missing, cleanup stays pending for a later sweep. A credential also expires at its own TTL.

**Archil disks: one per agent.** In Mode 2 every agent has its own disk. It is made on the agent's first run that uses
it, in the agent's selected region, named `agentrun-<server id>-i-<agent id>` (an id with
characters Archil doesn't take, or past 46 of them, is `h-` with its first 21 safe characters and 24 hex digits of its
SHA-256, so no agent's disk name is another's); making it is
idempotent by that name, and `GET /v2/agents/{agent_id}/archil` says which disk it is. A run's mount credential is minted
on its run's disk, so Archil refuses that token on every other disk: a run of one agent can't mount another agent's
files. This is the default, and it is enough for one owner: this server has no roles, and everything on it is its
owner's.

- **Isolating tenants.** A run's start may name another disk: `"archil_disk": {"disk_id": "dsk-…"}` on
  `POST /v2/agents/{agent_id}/runs` or `POST /v2/runs` (an agent given inline). The run then keeps its folder there, and
  its token is minted there, so a system that runs one agent for many customers (one expert, say) names a disk per
  customer. That disk is the caller's: agentrun never makes, renames or removes it. It takes the id Archil returned when
  the disk was made (`dsk-…`; Archil's API addresses disks by id, not owner/name), never a key or a region. The server
  reads the disk at Archil before the run is made: a disk in another region than the account key's, or none of that id,
  is a 422 naming the region, and no run is made; the claim reads it again, for a disk removed in between. The run's
  launch keeps the disk it used, and whether it was the launch's or the agent's, so every claim, revoke and reclaim of
  that run acts on that one disk, after a restart too. Any disk in the key's region may be named, by design: this
  server has one owner, and a backend that launches runs for its customers is a trusted caller. Isolation comes from a
  disk per boundary. On an API-only server a launch disk belongs to the first workspace whose run names it (see
  [Workspaces](#workspaces)).
- **The plan's disk limit.** Archil's free plan allows 5 disks per region. When Archil refuses to make an agent's disk
  for its plan's limit, the run fails in words ("your Archil plan allows 5 disks; upgrade or delete an agent"); no run
  falls back to a shared disk.
- **Removing an agent's disk.** This server archives agents and never deletes one, and an archive keeps everything,
  its disk included. `DELETE /v2/agents/{agent_id}/archil` deletes the agent's own disk at Archil (its runs' folders,
  its home and its learning with it) and frees a disk of the plan, once no live run of any agent is on it (a run of
  another agent may name it in `archil_disk`). The agent must be archived, unless its source manages it: an inline
  run's agent is never archived here, and its caller decides when it is done. The disk is marked as being removed
  before the live runs are counted: from then a new run of the agent on it is `409 agent_not_runnable`, and a run
  launched just before is refused at its claim, so no run starts on a disk being deleted. A refusal leaves the disk the
  agent's. It never touches a disk a run's launch named.
- **Before you upgrade.** In Archil mode, an agent's files from before this release stay on the old server disk at
  Archil; the agent starts on a new disk of its own. `diskId` is no longer a setting: there is no server-wide disk, and
  no agent falls back to one.
- **Who holds a run's token.** Archil's tokens reach a whole disk; nothing narrower exists today (a token user names
  no folder, and a mount names its folder on the client's side). So the token stays out of the run's reach: the runner
  mints it for the computer that mounts the run's folder, whose root helper alone takes it, and the run's tools in that
  computer never see it. The folder Workspace a runner hands a run's own process refuses `mountSpec()` and mints
  nothing. If Archil ships path-scoped tokens, a run's token narrows from its disk to its own folder with no other
  change.

**A Daytona computer's snapshot.** `AGENTRUN_DAYTONA_SNAPSHOT` names the snapshot (its id or name) every Daytona
computer is made from, as `AGENTRUN_DOCKER_IMAGE` names Docker's image; unset, it is Daytona's default snapshot. One of
the computer package's `box/Dockerfile` is built in the organization of `DAYTONA_API_KEY` with Daytona's Python SDK
(`pip install daytona`), which prints its name, a hash of the recipe:

```sh
DAYTONA_API_KEY=... python3 packages/computer/box/build-daytona.py   # prints snapshot=agentrun-archil-<12 hex>
```

A Daytona computer mounts the run's folder only where `DAYTONA_ARCHIL_EGRESS` names a self-hosted target's Archil
egress relay (see Mode 2 above), and then it needs this snapshot. A changed recipe is a new name, so build again after
an upgrade that changes `box/`. A Daytona [box](#sandbox) never reads it.

**An E2B computer's cloud and template.** Three optional settings beside `E2B_API_KEY`, each set in the environment or
saved in Settings → Computers as the keys are, and none a secret:

- `AGENTRUN_E2B_DOMAIN`: the domain of a cloud that speaks E2B's API. Each sandbox is under it, and the API is
  `https://api.<domain>`. Unset, `e2b.app`.
- `AGENTRUN_E2B_API_URL`: the API's URL, for a cloud whose API is not `https://api.<domain>`. It must be https, with no
  login, query or fragment, since the key goes to it; another is refused, naming the setting, before any call. Unset,
  `https://api.<domain>`.
- `AGENTRUN_E2B_TEMPLATE`: the template every E2B computer starts from, sandbox or desktop, in place of the box template,
  as `AGENTRUN_DAYTONA_SNAPSHOT` names Daytona's snapshot. An agent's `computer.image` may name it. A Mode 2 folder is an
  Archil mount in it, so it needs `box/Dockerfile`'s Archil client (`box/build-e2b.mjs` builds one).

`E2B_API_KEY` holds the key of whichever cloud the domain names, and the proxy (`HTTPS_PROXY`, `NO_PROXY`) is decided for
that domain and the API URL's host. The computer package's README lists the clouds that speak E2B's API and the settings
each needs ([E2B: other clouds](../computer/README.md#other-clouds-and-the-operators-template)).

**The template for `agentrun codex` panes (EXPERIMENTAL).** The script below builds an E2B template from the box
template with three additions: the pinned Codex under `/opt/agentrun-codex`, which a pane's sandbox then runs instead of
fetching, a service that reads that binary once in each new box while the server sets it up, and this build's computerd,
which create copies into place instead of uploading it (about a second). Name it in `AGENTRUN_E2B_TEMPLATE`. Build it
again after an upgrade that changes the Codex pin, `box/` or computerd: each is a new name. A template whose computerd is
not the server's still works: create checks the copy's sha256 and uploads its own.

```sh
E2B_API_KEY=... node packages/serve/scripts/build-e2b-codex.mjs   # prints template=agentrun-codex-<version>-<12 hex>
```

**Before unsetting `DAYTONA_ARCHIL_EGRESS` on a server with open runs.** Each open run's folder moves from the Archil
mount to a synced folder at its next claim. The synced claim reads the folder through Archil's file API, which lists a
link an exec made (a venv, `node_modules/.bin`) as a file and won't read it. So it takes the folder's links from the
`sync.json` beside it (`agents/<agent>/runs/<run>/sync.json`), which an Archil computer writes at its park and release
from 0.1.0-beta.45 on. A run whose last Archil claim ran an earlier release, or never reached its park or release, has
no record. If its folder holds a link, its next synced claim is refused. New runs need nothing, and neither do runs
that take no more messages (cancelled, failed, a workflow's, an imported or a learning run). Before the switch, run
0.1.0-beta.45 or later with the variable still set and count the runs at risk. The count is read-only:

1. List the disk under `agents/*/runs/*/` through the file API. Keep each run with files under `work/` and no
   `sync.json`.
2. Keep only the runs that can take a message (`GET /runs`): one not ended, or an agentic run that completed or that a
   person stopped, since a follow-up opens it again on the same folder.
3. Probe every file the listing has under each kept run's `work/` with a one-byte ranged GET. A 501 answer means a
   link: that run is at risk. A run with a file not yet probed stays in the count.

Claim each run left once on the mount (a message, or a resume), so its park or release records it, or accept that it
won't continue where it syncs. Unset the variable once the count is 0.

A desktop, a phone and a browser run in either mode. The run's folder is at
`/workspace` in every computer that mounts it: a sandbox always, and a desktop whose provider mounts the mode's folder
(Docker's in Mode 1, Agent37's and E2B's in Mode 2). A phone and a browser never mount it. On a desktop that mounts it, the
`shell` group's commands and the programs `processes.start` opens start in `/workspace` too, as `bash` does.

**Where `bash` runs.** It follows the mount:

- A computer that mounts the run's folder runs `bash` and the background tools (`bash_background`, `bash_output`,
  `bash_input`, `bash_signal`, `bash_list`). A call with no timeout runs 120 s, and none runs past 600 s.
- With no computer that mounts it (kind `none`, a phone, a browser, or a desktop that does not mount), in **Mode 1** the
  run has no shell at all: the folder is one of this server's own, and a command there would run on the server, able
  to read its data and its keys. The run gets `read`, `write` and `edit`, confined to its folder; `bash` and the
  background tools are not offered, and a `bash` call answers "bash is not available in this run: it has no computer to
  run commands in, and commands never run on the server itself." So an agent with no computer on a server without
  Docker gets the file tools and no shell.
- With no computer that mounts it in **Mode 2**, `bash` runs on Archil's serverless exec: a fresh container that holds
  the run's folder alone, never a process of this server. Only `bash`: the background tools answer that background
  programs need a computer. With a bash policy, every shell command requires Archil to deny network access.
  If Archil refuses that policy, the command fails with `REFUSED`. Serve never retries it with an open network.
  Server operations such as fetching a checkout keep their own network access. A command
  runs at most 295 s (Archil cuts a call at 300 s, and a longer timeout is refused, not cut); once sent it can't be
  stopped, so a cancel answers at once while the command runs on to its own deadline, holding the folder (later writes
  and commands wait for it); and its output comes back whole when it ends, not as it runs. Through Archil's file API a
  write does not keep a file's mode (a `0755` file is `0644` after a write), and a symbolic link a command made is never
  followed: reading one is refused, a write through a linked folder is refused, and `bash` refuses a working directory
  with a link on the way.
- **On an Archil region with no serverless exec (`gcp-us-central1`), bash needs a box.** Archil's AWS regions have the
  exec above; `gcp-us-central1` has none, so in Mode 2 there a run with no computer that mounts its folder has no shell,
  as in Mode 1, and Docker's box can't mount Archil. Give the agent a sandbox computer, or leave `bash` out of its
  tools. A new agent with `bash` (or another shell tool) and no computer is refused at its save or its `agentrun
  deploy`, `422 input_invalid` at `definition.computer`: "Agents without a computer have no shell on this server. Give
  the agent a sandbox computer to use bash: …". One that names the runner (or computer kind `none`) is refused at the
  tool: "bash needs a computer, and this agent runs without one: …". An agent saved with `bash` and no computer before is refused at each run,
  `409 agent_not_runnable`, in the first words, and no run starts. `capabilities.places.default_place` is `null` there, with
  those words in `default_reason`, and `bash` shows unavailable.

**The run's scratch.** `bash`'s `TMPDIR` is `.agentrun/tmp` in the run's folder, and a cut answer's full output is in
`.agentrun/output/`. The run's end removes both before its end commit: through the computer when it mounts the folder,
else through the folder itself. A computer that mounts the folder from Archil holds Archil's write delegation for it
until its release, so Archil refuses the server's own deletes there until then; the computer's deletes sync to the disk
before they answer. If that computer no longer answers, a Mode 2 run's scratch stays and the release logs why. A park
that keeps the computer removes neither.

**An agent with no setting.** With no `computer` and no `place`, the server decides at each run's start: in Mode 1, the
Docker sandbox where this server's Docker answers, else no computer; in Mode 2, no computer. A workflow always runs with
no computer.

**What a computer reaches.** A Docker sandbox reaches the hosts of `AGENTRUN_BOX_ALLOW` (by default the package
registries, GitHub and 1Password) through its egress proxy, and nothing else; `AGENTRUN_BOX_ALLOW=none` gives it no network. From a
server in a container the proxy also refuses the Docker host's own addresses, which the server reads through the socket
([in the published image](#in-the-published-image)). A
Daytona, Modal, E2B or Agent37 sandbox reaches the same list through an egress proxy on the vendor's machine, outside its
programs' network. An Orgo desktop has no network of its own (loopback only). A desktop (Docker's, Agent37's, E2B's) and
Local Chrome are open to the public internet, through their egress proxy, unless this server sets `AGENTRUN_BOX_ALLOW`;
then only those hosts (the default list, a sandbox's package registries, is no browsing policy). Either way the proxy
refuses private, link-local and metadata addresses. Phones and hosted browser computers use their vendor's network.
Paired computers use the paired machine's network. These computers are available by default. When you set
`AGENTRUN_BOX_ALLOW` to a host list, even the default hosts written out, Serve excludes computers that support
only an open network. Choose a provider that enforces the list or runs offline. With `AGENTRUN_BOX_ALLOW=none`,
Serve also refuses Local Chrome and any other provider that needs a network.

Serve checks open-only providers at discovery, run start and claim, including before it reattaches a computer.
An explicit restriction in either the saved launch or the current runner settings rules out these providers,
even for a run with `egress: "open"`. This setting covers the run's computer. Tools running on the server
have their own network access.

**Reading sandbox reports.** On `GET /v2/capabilities`, `sandbox.reporting` is true while at least one runner can
claim and every such live runner advertises adapter-run reports. Its `user` is `separate` only if all report separate
users. One shared user makes it `shared`. Missing evidence otherwise gives `unknown`. The `script_jail` setting is
`unknown` for a mixed or incomplete answer. A requirement alone proves no jail started. The earliest runner heartbeat
expiry bounds this snapshot. A new claim can see different runners and policy.

On `GET /v2/runs/{id}/timeline`, look for `phase` rows with `sandbox`. The reporting rules are versioned as
`policy_version: "sandbox/1"`. This identifies the interpretation of the fields. It does not identify an immutable grant.
Launch evidence accompanies the opening runner row when it is still queued. If setup already published that row,
the report gets its own phase. Share bundles omit sandbox reports and retain the anonymized runner row.

- A runner's launch reports the child process and user separation when known. `filesystem: "run_folder"` describes
  the run's file tools only. The run-folder shell runs on a computer, on serverless exec (`local`), or is absent
  (`none`). A computer can still expose its own commands without a run-folder shell.
  `command_credentials` describes the GitHub and 1Password environment grants configured for either kind of command.
  A configured grant can go unused. A bash policy withholds these grants. A serverless `deny_requested` records
  the request alone.
- For a computer, `requested` is the saved network request, `selected` the provider spec, and `enforced` the mode
  reported on an existing provider attach read-back, otherwise `unknown`. For example, a list can select
  `open` with `managed_by: "vendor"`. Only server-managed open uses the public-address rules above. A lazy sandbox
  can have a selection without ever starting. A read-back describes a point in time. It cannot certify every
  connection or the contents of a list. `expires_at` is the provider deadline when reported. Host tools and model
  requests have separate policies. The model's reach note describes the configured limit without naming hosts.
- A decision includes an opaque operation ID, layer, reason and phase. `dispatch: "not_sent"` means this operation
  stopped at the runner before dispatch. Request only the access it needs. A denied replay can still have
  `dispatch: "unknown"` because the first attempt may have run. Check the result before trying again. A recorded
  computer protocol refusal or lost answer is an `observation` with unknown dispatch, never proof of non-execution.

Reports omit command text, arguments, destinations, provider errors and credentials. Existing tool rows retain their
own previews. A claim keeps up to eight distinct snapshots, twelve unsent decisions, four uncertain decisions and
four observations, with at most one report per reason and phase every five seconds. Reports are best effort.
Missing rows give no assurance. This covers the adapter loop, including CLI adapters. It does not establish
confinement of a CLI's own descendants, interactive panes, workflow code or external services.

**One run's open egress.** A run started with `egress: "open"` reaches the public internet in place of the list, where
its computer's provider makes an open network through its egress proxy; a provider that makes none keeps the list, and
`AGENTRUN_BOX_ALLOW=none` still means no network. Only a server token sends it: the host decides which runs get it, and any other
credential is refused 403 (`details.reason: "server_token_only"`). The proxy still refuses private, CGNAT, link-local and
metadata addresses and the machine's own, and refuses mail's ports 25, 465, 587 and 2525 under any network. An open
computer's proxy allows 100,000 connections over its life, where a list's allows 20,000. A trigger's run is open only when the
launch hook's host sends the field on the firing's start. A pane start that asks for open joins only a live pane whose
launch recorded open (409 otherwise), and a pane that is open is joined, attached to (`/v2/runs/{id}/attach/{cli}`, every
CLI) and replayed under an idempotency key (a replay-only read too) by a server token alone: a console key or session gets 409, and nothing is
made or joined. So is every route that drives such a run: a follow-up message, a resume, start or raise, a take-over
or viewer (and the live view's socket), and a call into its computer. Answering its approvals, reading, stopping and
releasing it are not. An approval's answer with a note on such a run is refused 409 (`not_continuable`, reason `open_egress`) and
nothing is written: notes aren't passed to its agent, so answer again without one, and a deny then reaches the model as
the default refusal. While its launch can't be read, an answer with a note is a retryable 503, nothing written. A grade with a label
(whose feedback round would reopen the run for a turn on it) is the server token's alone on such a run: any other
caller gets 409 (`not_continuable`, reason `open_egress`) and nothing is written, or a retryable 503 while the launch
can't be read; a grade without one goes through. A learning replay of such a run that the server starts (a claim's check) carries its egress, on its own
run's list; one the owner asks for runs on that list without it. A replay reserved before this version runs without open egress. A pane with open egress is told the workspace disk's `desk/AGENTS.md` and agent `AGENTS.md` as its start read them at every later claim (a wake, a move), so a file written there after its start doesn't reach it. Its first claim keeps them whole or not at all: when one can't be read in time, the claim starts no CLI and a later claim reads them again, up to four claims, after which the run fails saying its instruction layers could not be read. The same goes when a key granted to the agent in 1Password can't be read in time to cut it from them, and the run then fails saying the keys could not be read. A folder with no AGENTS.md is no layer, and a pane that starts on no workspace disk keeps none, so a disk made later isn't read for it. It is told them as kept, cut of what the run carries, as a wake is. Codex panes on every network treat the working folder as untrusted on start and wake. They skip `.codex/config.toml` and set `project_doc_max_bytes` to zero to skip project instructions, including nested and fallback files. A `message_run` trigger, whose firings are its own, targets no such run. A launch that does not read just now, or does not read as one, is a
retryable 503 for such a caller, never taken for a launch without egress. A run whose computer resolves to none (and a native job or workflow run) is refused the field,
422. `capabilities.features.egress_open` is true only where the list is not `none` and a provider set up here, with no
run refused it, makes an open network through its proxy for a computer the list would not leave open already (a sandbox
under any list; a desktop or Local Chrome only under a list the operator set).

**Docker.** A Docker computer runs where this server's Docker answers. With `AGENTRUN_BOXES` not set at all (a plain
`npx @parcha/agentrun`), the server probes `docker` at its start (within 5 s) and offers it when Docker answers
(`ready`); `AGENTRUN_BOXES`,
when set, lists what it probes, and `AGENTRUN_BOXES=none` probes nothing. One log line says what it found:

    event=boxes available=<ids or none> unavailable=<ids> <id>="<why>" ...

A missing `docker` command says `Docker isn't running on this machine (no docker command on PATH): install or start
Docker, then restart AgentRun`; a daemon that does not answer says to start Docker or add this user to the `docker`
group, then restart AgentRun, since the probe runs once. A run whose agent names a Docker computer here is then refused
at its start in those words. Every other provider needs only its keys. A Docker desktop has no default image: it needs
one with an X server, and `AGENTRUN_DOCKER_IMAGE` names the image of every Docker computer, sandbox and desktop alike.

The keys belong to the server alone. A provider is handed its declared keys only when a run's computer starts or its
connection is tested, and no run's process gets them, in its environment or on its pipe.

## Models

An agentic revision names its model as `provider/model-id` (`"model"` in its definition), or names none and runs on
this host's default, `AGENT_MODEL`. With no `AGENT_MODEL`, a model provider's key, the server's own or saved as a
[tool key](#tool-keys), gives the default, the first of: `anthropic/claude-sonnet-5-5` with `ANTHROPIC_API_KEY`,
`openai/gpt-6.1-terra` with `OPENAI_API_KEY`, `particle/particle-1` with `PARTICLE_API_KEY`, `google/gemini-4-neon`
with `GEMINI_API_KEY`, `xai/grok-4.7` with `XAI_API_KEY`, `deepseek/deepseek-flash` with `DEEPSEEK_API_KEY`, then
`openrouter/openai/gpt-6.1-terra` with `OPENROUTER_API_KEY`. With none of those, pi's default is the first model of this
machine's Ollama that calls tools ([below](#on-this-machines-ollama)), and so is claude-agent's and Goose's. Set `AGENT_MODEL` for another. Direct Particle, Gemini, xAI and DeepSeek run on pi;
claude-agent takes the Anthropic one and codex the OpenAI one. A workflow revision names no model: each model node names a tier (`fast`, `default`
or `strong`), and the host maps it, `fast` to `AGENT_MODEL_FAST` and `strong` to `AGENT_MODEL_STRONG`, each falling back
to `AGENT_MODEL`. Capabilities show the mapping in `models` (`{source, route_prefix, fast, default, strong}`):
`source` is `gateway`, `providers`, `chatgpt` or `faux` (the published document marks `gateway` and `providers` as
`models/2`, beyond the contract's `managed`, `chatgpt`, `env` and `faux`), and `route_prefix` is the routing prefix this server puts before a gateway's
model ids (`agent-model`), which a client takes off to show the gateway's own id, and null with any other source.
`models` also says `ready`, whether a revision that names no model runs here, and when it does not, `needs`: `key` (no
model provider's key and no [ChatGPT sign-in](#on-a-chatgpt-plan), or none for the default's provider) or `model` (`AGENT_MODEL` names one this server does not
know); and `priced`, whether that model has a price here, which a run's `max_cost_usd` needs (false for a gateway
model with no price set that the catalog does not list in any form; null while `ready` is false, with no model to price). Where the models come from:

- `--faux MODULE`: every model is the module's (below), with no key and no network: `faux-1`, or for a tier the model
  id its variable names.
- `AGENT_MODEL_BASE_URL`: every model id goes to that one gateway, with one trailing `/v1` taken off the base first, as
  for every harness (OpenRouter's is `https://openrouter.ai/api` or `https://openrouter.ai/api/v1`): a Claude model on
  Anthropic's Messages API at `<base>/v1/messages`, where pi marks its prompt for Anthropic's cache (the Responses API
  carries no cache mark, so a gateway's bridge from it reads none), and every other model on OpenAI's Responses API at
  `<base>/v1/responses`. A model is Claude's when its id names Anthropic as its vendor (`anthropic/claude-sonnet-5.5`)
  or names none and pi-ai's catalog lists it under Anthropic (`claude-opus-5-5`); the gateway serves both APIs, as
  LiteLLM's proxy and OpenRouter do, with `AGENT_MODEL_API_KEY` as a bearer token on either. A revision's `provider/model-id` is sent whole, as a gateway like OpenRouter names its
  models `vendor/model`, and `AGENT_MODEL`, `AGENT_MODEL_FAST` and `AGENT_MODEL_STRONG` are sent as they are. Codex runs
  only the models its own catalog lists (OpenAI's): where `AGENT_MODEL` is a Claude model, `AGENT_MODEL_CODEX` names
  codex's own default, which a codex agent that names no model runs on (other harnesses keep `AGENT_MODEL`), sent as it
  is and priced by `AGENT_MODEL_CODEX_PRICE`, else as `AGENT_MODEL` is. Unset, codex runs on `AGENT_MODEL`. `AGENT_MODEL_PI` names
  pi's own default the same way, priced by `AGENT_MODEL_PI_PRICE`: behind a gateway claude-agent runs any id, so a pi default
  other than claude-agent's goes there, never in `AGENT_MODEL`. Unset, pi runs on `AGENT_MODEL`. For a
  gateway that wants the id alone, `AGENT_MODEL_GATEWAY_IDS=bare` sends a revision's model without its provider. Either way, a model named `agent-model/<id>` (the form `/v2/capabilities` advertises) goes to the gateway as `<id>`, a namespaced one (`fireworks/kimi-k3`) whole: `agent-model/` is AgentRun's route prefix, never part of the gateway's id. `AGENT_MODEL_API_KEY` is its key when it needs one. `AGENT_MODEL_PRICE` is `input,output,cacheRead[,cacheWrite]`
  in USD per million tokens, so a run's cost estimate has a price; `AGENT_MODEL_FAST_PRICE` and `AGENT_MODEL_STRONG_PRICE`
  price their tier's model, and default to it. `AGENT_MODEL_PRICES` prices every model on the gateway at once: one JSON
  object of the gateway's model id to its price, in USD per million tokens, so a model added to the gateway needs no
  change to AgentRun (below). `AGENT_MODEL_GATEWAY_CACHE_WRITES=uncached` says the gateway bills an
  answer's uncached input as cache writes on OpenAI's Responses API, as a LiteLLM proxy whose deployments set
  `cache_creation_input_token_cost` does while the usage it streams back reports no writes: such an answer's uncached input
  is then priced at the model's cache-write price where that is above its input price (gpt-6-sol: $2.50 against $2). Unset,
  an answer is priced as its usage reports it. `AGENT_MODEL_GATEWAY_KIND=litellm` says the gateway is LiteLLM, which writes no
  record of a stream its client stopped: a stopped request on it then counts the tokens seen of it, not the stop's
  allowance, a stop before the first token included (its input counted by the provider through the gateway where the wire
  can, else its byte bound). Unset, only a response's own LiteLLM call id says so, and a stop before the first token keeps
  its bound. `AGENT_MODEL_PRICES` is
  `{"example-large": {"input": 2, "output": 10, "cacheRead": 0.1, "cacheWrite": 2.5, "tiers": [{"inputTokensAbove": 272000, "input": 4, "output": 15, "cacheRead": 0.2, "cacheWrite": 5}]}, "vendor/example-small": {"input": 1.2, "output": 6}}` (made-up ids and prices, never a catalog's):
  each key the id the gateway serves, a namespaced one whole, and `tiers` optional, the catalog's own long-prompt prices
  (a request whose input passes `inputTokensAbove` is priced at that tier whole). A cache price left out (`cacheRead`, `cacheWrite`) is the input price, in the base price and in each tier, so a forgotten field never bills cached input at $0; an explicit `0` stays 0. (`AGENT_MODEL_PRICE` keeps its own rule: `cacheRead` 0.) A run's model finds its price by its own id in each form a run
  carries it (`example-large`, `agent-model/example-large`, `vendor/example-small`, and `example-small` where a revision
  named `vendor/example-small` and the gateway takes ids bare) and by no other: never the last segment of a namespaced
  key, another vendor's model of the same name, or the id with its version written the other way. The order: a model's own
  single price (`AGENT_MODEL_PRICE` for `AGENT_MODEL`, a tier's or a harness's for the model it names), then the map, then
  `AGENT_MODEL_PRICE`, `AGENT_MODEL_FAST_PRICE` and `AGENT_MODEL_STRONG_PRICE` for any other model, as they always applied, then the catalog. Unset, every
  price is what it was. A model the catalog does not list that the map prices runs under a spend cap and shows
  `models.priced: true`; the model's window (128,000 tokens), output ceiling (32,000) and thinking levels are the ones any
  gateway model the catalog does not list has. A map that does not read (not JSON, an id with a space or under
  `agent-model/`, a price that is not a number from 0 to 100,000, a field it does not know, an entry with no `input` or
  `output`) stops the server's start and fails a run on the gateway, in words that name the model and the field and never
  quote the map. A runner prices its runs from its own environment, so it needs the same map; `AGENT_MODEL_PRICES` is not
  one of the names a server lists for `agentrun-serve runner --check` (a runner of an earlier release refuses to start
  for a name it lacks), so the server says beside them how many models its map holds and a fingerprint of it, and the
  check says `ok` for the same map and `warn` for every difference (another map, one side without it, or a server of
  an earlier release that says nothing), with both counts and fingerprints and which side to fix; the runner says the same
  line in its own log at its start. A difference never stops a runner: the server's note is written at its start and the map changes with
  each model launch, so a runner that came up before its server, was restarted beside a newer one, or was rolled back
  would otherwise crash-loop. Only a map that does not read is `bad` on the runner. Roll a release out in any order, any
  time: a runner on another map than its server prices its runs from its own, and the server only decides by its own whether the run may start,
  until the two are the same, which the warning says. The cap during a run is kept by the runner's map. When a price rises, replace the runners first, or together with the gateway's price: a runner with the lower price keeps a lower cap figure than the gateway bills. With `AGENT_MODEL_FAST_PRICE` set and `AGENT_MODEL_FAST` not set, the map wins on the fast tier. An id listed twice in the map takes the last price. With no price set, a model id pi-ai's catalog knows (`gpt-6-luna`, say)
  takes the catalog's list price; one it lists only with its version's separators written the other way (a gateway's
  `gpt-6-1-terra` for the catalog's `gpt-6.1-terra`, `claude-haiku-5.5` for `claude-haiku-5-5`) takes that entry's price,
  only when every entry of that form lists one price (else none), and the id sent to the gateway stays as named; any
  other has no price: its answers' cost is unknown, so the run's `cost.usd` is
  `null`, never $0. A model the catalog lists at $0, or one `AGENT_MODEL_PRICE=0,0` prices, is a known $0. A revision's `provider/model-id` takes that provider's
  entry when it is paid; a bare id, a provider the catalog does not list for it, or one it lists at $0 takes the highest
  price any provider lists (one entry's whole price, the most input plus output; a $0 entry never wins over a paid one),
  as the gateway does not say whose model answers. A run with `max_cost_usd` on a model with no price is refused before it
  starts: 409 `agent_not_runnable`, whose `error.fields` entry names `definition.model`, the reason `not_set_up_here`, "The
  model <id> has no price here, so a run's spend cap cannot be kept on it." and the `fix` naming `AGENT_MODEL_PRICE` and `AGENT_MODEL_PRICES`, as
  every 409 `agent_not_runnable` names each thing that keeps a run from starting; an agent saved with a default cap on one
  gets that as a warning. One
  without a cap runs, on every harness, with each request's cost unknown: codex's and opencode's proxy books it unknown,
  never $0, so the run's `cost.usd` is `null` and `/usage` counts it in `unpriced_runs`.
- A model gateway saved in the console (Settings → Model keys → **Use a model gateway**), the same gateway kept in the
  store instead of the environment, for a LiteLLM or other OpenAI-compatible proxy the owner already runs: its address
  (the one rule `AGENT_MODEL_BASE_URL` follows), its key (optional; sealed under the seal key, never shown again, never in
  a run's environment), how it takes ids (`as_named`, or `bare` as `AGENT_MODEL_GATEWAY_IDS=bare`), and the default
  model of each tier (`AGENT_MODEL`, `AGENT_MODEL_FAST`, `AGENT_MODEL_STRONG`). **Test** asks the gateway's
  `GET <base>/v1/models` from the server, with no redirect followed, and lists the ids to pick from. A save or removal
  takes effect at once, with no restart: capabilities read it, and the runner reads it at each claim. Over the API:
  `GET`, `PUT` and `DELETE /v2/settings/model-gateway` and `POST /v2/settings/model-gateway/test`; every one but the GET
  takes the owner's signed-in session, never the API token. Which wins: `AGENT_MODEL_BASE_URL` set where AgentRun starts
  makes the environment's gateway the one in force, whole, and the saved one is not read (its `PUT` and `DELETE` are 409
  `key_set_by_server`); else the saved gateway is in force with its own key alone (never an `AGENT_MODEL_API_KEY` set
  without a base URL), and each of `AGENT_MODEL`, `AGENT_MODEL_FAST`, `AGENT_MODEL_STRONG` and
  `AGENT_MODEL_GATEWAY_IDS` set where AgentRun starts wins over its saved field. A saved key goes only to the origin it
  was saved for: changing the address to another origin asks for the key again (or `api_key: null`, no key). With no key
  saved, each run brings its own (`model_key`, below). Prices are read as for `AGENT_MODEL_BASE_URL`
  (`AGENT_MODEL_PRICE`, `AGENT_MODEL_PRICES`, else the catalog). Removing it puts the provider keys back in force.
- A ChatGPT plan signed in here ([below](#on-a-chatgpt-plan)), with no provider's key: `source` is `chatgpt`, and pi
  and codex run on the plan's models (`chatgpt/<model-id>`) with no key.
- Otherwise pi-ai's providers serve them, each with its key from the environment (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
  `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, Bedrock's `AWS_*` keys, ...), and its catalog prices the run. The `AGENT_MODEL`
  variables are then `provider/model-id` too. The launcher holds every key pi-ai reads, as it holds the rest, and a run's
  process is handed a model key only when its model needs it: a pi run its model's provider's (a run on Gemini
  `GEMINI_API_KEY`, one on `openrouter/...` `OPENROUTER_API_KEY`; a workflow each of its tiers'), or `AGENT_MODEL_API_KEY`
  through the gateway; a codex run `OPENAI_API_KEY`, or `AGENT_MODEL_API_KEY` through the gateway; a claude-agent run
  `ANTHROPIC_API_KEY`. No run gets another's. A workflow's decision nodes get their providers' keys on the claim's own
  environment, whatever its model, and only those ([Safety](#safety)).

A definition is checked for what keeps it from running here when it is saved, with the same checks a run makes before
it starts:

- What no setting of this host fixes refuses the save, `422 input_invalid` by field, and nothing is written: a tool
  this host does not bind (`definition.tools[i]`), `bash` on an agent whose place is not a sandbox (in Mode 1), a model pi-ai does
  not know when no gateway is set (`definition.model`, saying why), empty instructions (`definition.instructions`), and a workflow that needs a tool
  call this host does not run, code, or a model node tool outside `workflows.node_tools` in `GET /capabilities` (`definition.workflow`, one
  field per need).
- What a setting of this host fixes saves, and the `201` or `200` carries it in `warnings` (`[{field, reason:
  "not_set_up_here", message}]`, empty when there is none): no key for the model's provider, no default model for a
  revision that names none, no model for a tier a workflow's nodes name, no key for the decision provider a workflow's
  typed questions name ([decision workflows](#decision-workflows)). A decision provider this server does not have
  refuses the save. A definition that asks to learn on a server whose learning is off (`--learning off`) saves too,
  with a warning at `definition.learning` (reason `not_allowed`): its runs start and learn nothing
  ([learning](#learning)).

A run is refused before it starts, `409 agent_not_runnable`, saying which, for any of these: a warning the host has not
fixed yet (never the learning one: that run starts), or a revision saved before these checks. A run needs only the tiers it uses: an agentic one its model or the default, a workflow the tiers its nodes name, so a
workflow of fast nodes runs with `AGENT_MODEL_FAST` and no `AGENT_MODEL`.

An agentic run accepts a native reasoning `effort` (`low`, `medium`, `high`, `xhigh` or `max`) when its model and
harness support it. Read `GET /capabilities` for the default model's `harnesses[].effort_levels` and each model's
`model_effort_levels`, keyed by its full id. An empty list means there is no advertised override. For compatibility with
older clients and trigger targets, explicit `low`, `medium` and `high` still reach the harness even when the model
omits the level from its choices. The provider can map or ignore the request. For example, Pi sends `high` for
`medium` on `particle/particle-1`. If the harness itself cannot take the level, it uses its own default and skips
saved overrides. An explicit `xhigh` or `max` requires support or the start returns
`422` on the `effort` field. If you omit it, the run uses its revision's `thinking`, then
the host's `AGENT_THINKING` if the revision has no setting. An absent or incompatible saved level leaves the
harness default in effect. The launch and metrics record the harness override before provider mapping. Effort adds no instructions
to the prompt. A workflow model node that names its own thinking level keeps it.

### Per-run model keys (LiteLLM virtual keys)

A caller can hand each run its own model key, such as a [LiteLLM](https://docs.litellm.ai/docs/proxy/virtual_keys)
virtual key minted for that run, with `model_key` on `POST /v2/runs`, `POST /v2/agents/{agent_id}/runs` and
`POST /v2/runs/{run_id}/messages`. AgentRun uses that key for every model request tied to the run and never mints,
lists or revokes it: the caller owns the key's life.

**Run without a server key: callers pass a per-run key.** There is no setting. Point `AGENT_MODEL_BASE_URL` at the
gateway and give the server no model key of its own (no `AGENT_MODEL_API_KEY`, nothing saved in Settings → Model keys).
The server and its runners start, and capabilities read ready, with no standing key. Then:

- A run with `model_key` spends on that key alone.
- A run without one, whose model goes to the gateway, is 422 `model_key_required` at its start, before any model call.
- A message that would start a new turn (the run's last turn ended) without `model_key` is also 422
  `model_key_required`, and nothing is written.

A server that does hold a key spends it on a run that brings none, as before, and never on a run that brings its own.

Where the key goes: to the gateway at `AGENT_MODEL_BASE_URL` only, which every pi and codex model and every workflow
model node is sent to, and to Anthropic's Messages endpoint when `ANTHROPIC_BASE_URL` names the same origin (claude-agent
on the gateway). A key sent with a run whose model goes elsewhere (no gateway, a native run, a model routed to a
provider's own API) is 422 at `model_key`, never kept unused.

```sh
# Mint a virtual key for this run (LiteLLM's proxy, with its master key; your backend does this, never the agent).
KEY=$(curl -s https://litellm.example.com/key/generate \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" -H 'content-type: application/json' \
  -d '{"duration": "1h", "max_budget": 2, "metadata": {"run": "ticket-4521"}}' | jq -r .key)

# Hand it to the run.
curl -s http://127.0.0.1:7340/v2/agents/support/runs -H "Authorization: Bearer $AGENTRUN_TOKEN" \
  -H 'content-type: application/json' \
  -d "{\"input\": {\"content\": \"Triage ticket 4521\"}, \"model_key\": \"$KEY\"}"

# A follow-up turn gets a key of its own.
curl -s http://127.0.0.1:7340/v2/runs/$RUN_ID/messages -H "Authorization: Bearer $AGENTRUN_TOKEN" \
  -H 'content-type: application/json' -d "{\"content\": \"And the refund?\", \"model_key\": \"$NEXT_KEY\"}"

# When the run is terminal and GET /v2/runs/$RUN_ID reads learning_work.state other than "running", revoke it.
curl -s https://litellm.example.com/key/delete -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
  -H 'content-type: application/json' -d "{\"keys\": [\"$KEY\"]}"
```

Custody, as for a per_run MCP server's `mcp_auth`:

- The key is taken out of the body before anything reads it. It is never in the run's saved body, its timeline, its
  view, a log or an `Idempotency-Key`'s fingerprint. A retry with a new key answers the first request's run and keeps
  its first key.
- It is sealed with the run under the server's seal key, bound to the gateway's origin then. A runner opens it at each
  claim, a reclaim after a runner's crash included. A gateway moved since never receives it.
- Each model route reads it per request through the kernel model proxy. The harness, its tools and its sandbox never
  see it, and the run's redactor cuts it from anything the run writes.
- A message's `model_key` replaces the run's key from the next model request on: the runner reads it again when it
  takes the message, before the message reaches the session. That holds while the turn is still going, and for a run
  that started on the server's key and gets its first key from a message. If that read fails, it is tried again; if it
  keeps failing, the message waits untaken and is delivered again, never run on the key held before it or the
  server's. A stop or cancel sent after it still reaches the run. A message without one keeps the key the run holds.

**Waiting on a spent key.** A run started with `on_model_key_spent: "wait"` does not fail when the model gateway
refuses its own key because the budget is spent, or the key or its team is blocked, before any provider was called. Its
turn ends and it reads `input_required`, `idle`, with `pending.kind` `model_key_spent` (`said`, the gateway's words,
and `at`). The refused request costs nothing and is not asked again, but for two cases. Refused as spent while other model
requests of the run are open, it waits for them to end and is asked once more. Refused at a cost equal to the key's
budget while the run itself has spent less than that budget, it is asked again after growing gaps, for about 65 seconds.
The last answer stands. A message with a new `model_key` starts the next
turn of the same run, its conversation, the run folder's files and finished steps kept; a tool call or sub-agent still
in flight is cut as a stop cuts it. The run's computer is let go while it waits, once the run folder is saved: anything
on it outside the run folder (installed packages, other files, running processes) is lost, and so are the latest writes
if that last save fails. A cancel ends the waiting run; a stop changes nothing, as on any stopped run. The default, `fail`,
fails the run, as does every other refusal: a provider's 402 or rate limit, a revoked key, the run's own cap. It acts
on pi, claude-agent, codex, opencode and the ACP harnesses that run on a model key; a workflow run, a pane, a media
program, a backend SDK run and cursor fail as before. Such a run spends only its caller's keys, a completed one too: a
message that opens a turn without `model_key` is 422 `model_key_required`, nothing written. A run that took the option reads `on_model_key_spent: "wait"`, in
its start's answer too; absent, it does not wait. `capabilities.features.model_key_spent_wait` says the server takes it.
While a runner of an earlier build is there, a message that brings a new `model_key` to such a run as it waits, stands
stopped or has completed is 503 `unavailable`, retryable, as a start that asks to wait is: nothing is written, the key
is not kept, and the run stays as it is. Stop and cancel check `last_message_id` against the message the run read names as
`after_message_id`.

**Lowering a cap with a message.** A message to a run that is stopped, or waits on a spent key, may carry
`max_cost_usd`: a new, lower cap for the whole run, written with the message and in force before the next turn's first
request. The answer carries `max_cost_usd`, on a replay too. A message only lowers: a cap at or above the run's (raise
it with `PATCH`), below what it spent, or over a spend that is not final yet (a bound, an unknown cost, a call still
held) is 422, and so is one on a run started with `limits`; a run in any other state, or that moved on meanwhile, is 409
`not_continuable`. Nothing is written then, the message included. From then on every `PATCH` of the run's cap sends
`after_message_id`, and is 409 `raise_superseded` without it: a raise written for an earlier turn never undoes the
lower cap. The run's read gives `after_message_id` (the newest message's `message_id`, null while the start alone has
opened its turns); a message may send it back too, and is refused the same way once the run has taken a later
message.

**The revoke contract: `learning_work`.** The write that ends a run's turn erases its key from the store. Every model
request tied to the turn finishes before then: the job, its subagents, its learned workflows' nodes, its end-of-run
compile turn. A run that learns also starts learning work on its key at its end: a learned workflow's check (replay
runs) and its audit (a shadow run). Each of those runs takes a copy of the key sealed for it alone, and the write that
ends that run (or its purge) erases the copy. They are capped at their share of what the run's cap leaves at its end;
with too little left they are dropped and spend nothing. GET `/v2/runs/{run_id}` says where that work stands in
`learning_work`:

- `state`: `none` (the run started none), `running` (its compile turn, or a run in `runs`, is still going) or `ended`
  (all of it finished or dropped, at `ended_at`). It only moves forward once the run is terminal; a lost or cancelled
  child counts as ended.
- Revoke the key once the run is terminal and `learning_work.state` is not `running`. No request of the run or its
  children answers 401 for it then.
- `dropped`, when any piece dropped before it started: each one's `kind` (`replay` or `shadow`), `reason`
  (`no_budget`), `at` and `detail` in words. The run's timeline has a `learning` row for each, saying the same.
- `deadline_at`, while `running`: the latest instant that work may still spend on the key. It is the later of the
  compile turn's start plus its 10 minute timeout and each child's start plus 30 minutes, and it only moves later. The
  server cancels a child still at work at its 30 minutes, as a person's cancel is, and it then counts as ended. Set
  the key's expiry no earlier than `deadline_at` as a backstop for a missed read; `state` stays the signal to revoke on.
- A purge of the run (`DELETE /v2/runs/{run_id}`) while its check's replays still run cancels them and erases their
  copies first, and answers only once they have ended: after a 204 nothing spends on the key. A live shadow audit
  refuses the purge (409 `run_not_final`), as any run made from it does.
- What those runs spend is the run's own learning: its `cost.learning_usd`, with the replays as `cost.check_usd` and
  the shadow as `cost.shadow_usd`, never a workflow revision's spend.

| Spend | With the run's key | Server holds no key, run brought none |
| --- | --- | --- |
| A shadow audit, a learned workflow's replay check | On a sealed copy of the run's key, at its end, within its cap's room (listed in `learning_work`) | Skipped, logged |
| A grade's feedback round (`PUT /runs/{id}/grade`) | A new turn with no key: the server's, else not opened | Not opened; the grade is kept |
| An owner's replay, an SDK run's compile turn | Tied to no run's key | 409 or skipped, in words |
| A trigger's firing | Starts a run with no key | 422 `model_key_required` for the firing |

### Jev on a model gateway

For LiteLLM with a TypeSafe pass-through, set `AGENT_MODEL_BASE_URL` to the gateway at startup on the server
and every runner. Use HTTPS or a trusted loopback forwarder. Serve drops a trailing `/v1` and sends Jev requests
to `/typesafe/v1/systemone`. Supply a separate virtual key restricted to this route as
`AGENTRUN_JEV_OPERATOR_KEY`. The runner keeps the key and admits each run's request before sending it.
For page checks the run sends only bounded text. The runner supplies the questions and returns the verdict.

| AGENTRUN_JEV_ROUTE | Workflow decisions and web ranking | Page, browser and MCP result checks |
| --- | --- | --- |
| `operator_gateway` | Operator account, including runs without a model key | Operator account |
| `run_gateway` | Workflow decisions require the run's own model key. Protected direct-web runs skip ranking even with a key. | Operator account |

With `run_gateway` and direct web admission (`tool_admission_v1`), a ranking request is refused before
dispatch with “Web admission unavailable for this route.” The run's key incurs no ranking charge.

On either route, workflow decisions run on `jev-1.16.0`. A node may omit `model` or name `jev-1.16.0`. Serve
rejects any other model, aliases such as `jev-latest` included, before sending a request. A saved workflow that
names another one shows a run blocker and starts no run (`409 agent_not_runnable`): change the node's `model` to
`jev-1.16.0` or remove it. Ranking
and guard checks always use `jev-1.16.0`.

Both selections keep decision and ranking receipts and spend limits. On the operator route, decisions and
ranking draw the run's `typesafe` allowance and pool unless `AGENTRUN_ABSORBED_PROVIDERS` includes `typesafe`.
Guard checks never draw on the run's budget.

`AGENTRUN_JEV_OPERATOR_RUN_USD` sets the operator spend safety ceiling per run, including runs in the runner process. It defaults to
USD 0.50 when unset. Set it to a non-negative decimal amount in USD.
Past the ceiling, `gate` withholds the page, and `shadow` and `warn` deliver it unchecked. Page checks of runs on a
host's own model login count against it too, on TypeSafe's key as on the operator route.
`0` turns off operator Jev calls. In gate mode a missing check withholds the page. Set the guard mode to off to skip checks.
An empty or malformed value prevents the server and runner from starting. Both routes count operator
guard calls against it. The operator route also counts decisions and ranking, including absorbed calls.
The runner reserves the input bound before sending, rounds spend up to a microdollar and retains the hold
for an unknown outcome across restarts. Raising the run budget cannot raise the operator ceiling.
When a check cannot fit, gate withholds the content. Shadow and warn record the check as unjudged with
reason `operator_jev_ceiling`. Off skips the check. A refused decision or ranking fails its step.
Runs in the runner process use the same ceiling for operator decisions and checks. A page held by a
positive ceiling there can be retried. Operator ranking requires an isolated run with a ranking handle.
The ceiling holds the checks of the operator routes (`AGENTRUN_JEV_ROUTE`) and those a runner makes for a host-login run
(below). It does not hold the checks a run makes on a server's own TypeSafe key, with Jev on or off: there `0` does not
stop them, and turning the guard off does.

A missing operator key makes operator checks unavailable. A bad route or gateway makes Jev unavailable.
Neither selection uses a saved gateway, direct TypeSafe key or OpenRouter as a fallback. Capabilities report
configuration. To verify access, make a test decision and check the account on the gateway.

Leave the selector unset to use the automatic routes, including a direct `TYPESAFE_API_KEY` or OpenRouter.
Parallel and OpenRouter retain their own provider keys.

### Per-run tool keys

A caller can hand a run its own tool keys with `keys` on `POST /v2/runs`, `POST /v2/agents/{agent_id}/runs` and
`POST /v2/runs/{run_id}/messages`: `{"PARALLEL_API_KEY": "..."}`. The run's tools use each one in place of the server's
key of that name. The names a run can carry are the tool keys: `FIRECRAWL_API_KEY` (`web_search`, `web_fetch`), `PARALLEL_API_KEY`
(`web_search`, `web_fetch`, Parallel decisions), `MONID_API_KEY`, `BROWSERBASE_API_KEY` with `BROWSERBASE_PROJECT_ID` or `KERNEL_API_KEY` (`browser`) and
`TYPESAFE_API_KEY` (Jev). A model key goes in `model_key`, above.

```sh
curl -s http://127.0.0.1:7340/v2/agents/searcher/runs -H "Authorization: Bearer $AGENTRUN_TOKEN" \
  -H 'content-type: application/json' \
  -d "{\"input\": {\"content\": \"Find the release notes\"}, \"keys\": {\"PARALLEL_API_KEY\": \"$CUSTOMER_PARALLEL_KEY\"}}"
```

- A name that is not a tool key, or one no tool of the run's revision reads (its tools, its workflow's nodes and
  decision providers, and the keys its template declares), is 422 at `keys.<NAME>`, the value never echoed. So is a
  value that is not 8 or more characters of visible ASCII (`invalid`), as a header carries it: the runner could
  not cut a shorter one from what the run writes.
- The keys are taken out of the body before anything reads it, as `model_key` is: never in the run's saved body, its
  timeline, its view, a log or an `Idempotency-Key`'s fingerprint. They are sealed with the run's launch, opened at
  each claim for its tools alone, and erased from the store by the write that ends its turn. Since no read after that
  could cut them, the runner cuts them from everything the run writes, as it writes it. To cut them, the runner's
  redactor keeps each value in memory for as long as the runner runs, as it does a run's `model_key`.
- A message's `keys` replace the run's in the message's own write, read from the run's next claim on; a turn still
  going keeps the keys it opened. `keys: {}` leaves the run none. A message without them keeps the run's, which are
  none once its last turn ended.

**Tool keys each run brings: `AGENTRUN_RUN_KEYS=1`.** Off, a template's apply refuses a tool key the server does not
hold (409, as before). With `1`, a template's apply makes its agent though a tool key it declares is not set here, with
a warning, and each run of that agent must bring the key in `keys`: without it, the run is 409 `agent_not_runnable` at
`keys.<NAME>` before anything is made, and so is a message that would start a turn. Keys the server holds are still
used by runs that bring none.

A trigger's firing brings no keys, so no trigger is made whose firings would start or message such runs without them.
The apply skips the template's triggers with a warning at `triggers.<N>` (`not_set_up_here`, the apply still 201),
unless the [launch hook](#launch-hook) is set, which hands each firing to your backend to start the run with its keys.
`POST /v2/triggers`, or a `PATCH` that moves a trigger, is 409 `agent_not_runnable` naming the keys for a trigger that
would start runs of the agent with no hook, or message one of its runs, hook or not. A `message_run` trigger made
before the setting was on, or while the server held the key, fails each firing with that 409 and sends nothing. An
update apply that skips a trigger leaves the agent's trigger of that name as it was; when that one is on, it still
fires until you turn it off. A firing that would start a run of the new revision is refused 409 for the keys it owes and
starts no run, but a `message_run` firing aimed at a run of an earlier revision that owes no keys still reaches that run,
which may spend. The skip's warning names the trigger and says how to turn it off.

`MONID_API_KEY` stays the server's even with the setting on: an agent's monid tools are checked with it when the agent
is saved, before any run, so a template that grants them is still refused at its apply (409 at
`secrets.MONID_API_KEY`) where the server has none. A run can still bring its own monid key to use in place of the
server's.

**Timeline rows without cost words: `AGENTRUN_NO_COST_WORDS=1`.** For a backend that prices runs its own way. Off, a
run's Timeline says its cost in words, as before: "Cost: $0.0624 over 2 model requests and 1 metered tool call", "Tool
cost: fal charged $0.0600 for mcp:fal/run_model", "Spent $0.06, $0.02 over the run's cap of $0.04". With `1`, the
served Timeline (`GET /v2/runs/{id}/timeline`, its stream, and the run's export) says the same rows with no figure:
"2 model requests and 1 metered tool call", "mcp:fal/run_model via fal", "Over the run's cap", and a reply the cap cut
short "…: all that was left of the run's cap could buy.". A dollar cap's wrap-up note reads "Near this run's spend cap;
the model was told to wrap up." (the model is told the note with its amount, as before). Each row's `usage` is
unchanged either way, so a reader that shows a cost reads it there.

### Direct Particle-1

Save a Particle key in **Settings → Model keys → Particle**, then select `particle/particle-1` with the **Pi** harness.
Alternatively supply `PARTICLE_API_KEY` where AgentRun starts and set `AGENT_MODEL=particle/particle-1` (or a workflow's
`AGENT_MODEL_FAST` / `AGENT_MODEL_STRONG`). Get an inference-enabled key from [Particle's platform](https://platform.particle.ai/).
The key uses the existing sealed storage and provider-scoped handover; it is not placed in run environments. Saving
it checks `GET /v1/models`, which performs no generation. No OpenRouter key is required.

The provider sends native Chat Completions to `https://api.particle.ai/v1/chat/completions`, using request alias
`particle-1`. The [official catalog](https://docs.particle.ai/models) lists text/image input, a 1,048,576-token combined
context and a 131,072-token output ceiling (the API's omitted-limit default is 32,000). Strict schema guarantees are
not advertised. AgentRun sends native tools and `reasoning_effort`; it does not reuse OpenRouter's reasoning object or
its measured text-tools caching workaround. Existing `openrouter/particle-ai/particle-1` definitions and the code-review
template keep their OpenRouter route.

Supported scope is Pi agentic runs and workflow model nodes (including nested learned workflows) through Pi's
existing local proxy. Codex, Claude Agent and OpenCode do not support this direct provider. Particle's
[Responses API](https://docs.particle.ai/responses) is WebSocket-only; it does not implement HTTP `POST /v1/responses`.
Pointing `AGENT_MODEL_BASE_URL` at Particle's global or US API is therefore refused with setup instructions. This
integration currently uses the global endpoint and regular service only; it does not expose regional routing, Flex,
WebSocket steering, files or other Particle models.

The [reasoning levels](https://docs.particle.ai/reasoning) map low to low, medium/high/xhigh to high, and max to max.
Pi requests with thinking off explicitly send `none`, rather than inheriting the API's high default. Native tool
continuations retain the assistant's reasoning and tool-call IDs. Nested learned-workflow and `llm` side calls take
the model's limits and reasoning configuration from the live session port, preserving their requested effort.

An opaque hash of the Pi conversation ID becomes `prompt_cache_key`, within Particle's 256-byte limit. Side requests
without an ID share a key for the lifetime of their route. `cacheRetention: "none"` omits the explicit hint;
Particle may still derive affinity and cache the prompt. Read the returned cached-token count, since
[affinity does not guarantee a cache hit](https://docs.particle.ai/prompt-caching).

Usage keeps the provider's token counts: uncached input is prompt tokens minus cached input, and reasoning is a
breakdown of completion tokens, never added to them again. Cost is an **estimate at regular peak list prices**:
$0.25 uncached input, $0.03 cached input and $1 output per million tokens. The same rates reserve the run's cap.
[Off-peak discounts, Flex and account-specific pricing](https://docs.particle.ai/usage-billing) can change the bill;
Chat usage does not supply an authoritative dollar total. Missing or malformed usage, or a stream missing its terminal
`[DONE]`, fails the request with unknown cost rather than reporting a free completion. Cancellation aborts the provider
request, but does not undo tokens already generated or guarantee final usage.

Provider and session transports disable retries. A Pi claim using Particle, including one of its subagent tiers,
also disables automatic conversation retries for the whole claim. Errors are surfaced for the caller to decide;
even a pre-admission 429 is not retried automatically. This changes request retry configuration, not recovery
admission, dispatch, journal fencing, restart or cancellation behavior; the recovery models do not change.

Offline regressions cover streamed native tools, continuation, reasoning, cache accounting, missing usage, cancellation,
errors, credential scoping and actual Pi conversation retries. A live pass against Particle's API (2026-11-18, twelve
checks) saved a key, then completed a plain run, tool calls continued after the model's reasoning, a follow-up, a
cancel, a capped run and a workflow's model nodes. Replies reported cached input tokens and no cache writes, and each
priced run's cost equaled its tokens at list price. A later workflow run (2026-11-19, three requests) matched
Particle's usage page: the same cached, uncached and output token counts, and the same cost to the six decimals the
page shows. Not yet seen live: a rate limit or server error from Particle. The protocol fixtures alone are not
evidence of live compatibility.

### On a ChatGPT plan

A server needs no model key to start, on any of its deploys. With none, capabilities say `models.ready: false` and
`needs: "key"`, and each harness's `reason` names the keys it takes. Codex's and pi's add "or sign in with ChatGPT
(Settings → Model keys) to run it on your ChatGPT plan" (after an expiry: "your ChatGPT sign-in expired: sign in again
(Settings → Model keys)"), and their entries say `needs: ["key", "chatgpt"]`; Claude Agent's and OpenCode's say
`needs: ["key"]`. The console's first screen then offers **Continue with ChatGPT** beside **Add a key** (also under
Settings → Model keys), and its "What runs here" reads `needs`: Codex and pi "run after Continue with ChatGPT". The owner
signs in with their ChatGPT plan, and pi and codex run on it with no key. Claude Agent, OpenCode, Jev decisions and paid
tools still need their own keys.

The sign-in is the owner's alone, over the owner's signed-in session (the API token gets `403`, as for every secret):

- `POST /v2/settings/chatgpt/sign-in` answers `authorize_url`, OpenAI's sign-in page, and `expires_at`: one sign-in
  waits at a time, for 10 minutes, and starting again replaces it. Where the browser and the server share a computer
  (`npx @parcha/agentrun`), it finishes by itself. On a server that isn't this computer (Render, a container), the
  sign-in tab ends on a page that won't load: copy its whole address into the console, which sends it as
  `POST /v2/settings/chatgpt/sign-in/finish` `{"redirect_url": "..."}`.
- `GET /v2/settings/chatgpt` says `state`: `signed_out`, `pending` (with `authorize_url` and `expires_at`), `signed_in`
  (with `email`, `plan` and the plan's `models`) or `expired`. A `pending` sign-in with no code back after its first
  minute also carries a `hint`. It names the likely cause first: the ChatGPT workspace's admin has turned off open-source
  apps (External access → OSS → Use ChatGPT plan). OpenAI shows that refusal on its own page and never sends the browser
  back.
- `DELETE /v2/settings/chatgpt` signs out: it removes the sign-in here and revokes it at OpenAI, and answers
  `{"revoked": true}` when OpenAI confirmed it (or nothing was signed in, as when it only cancels a waiting sign-in).
  When OpenAI didn't confirm it, the answer is `{"revoked": false, "message": "Signed out here. OpenAI didn't confirm
  the revocation: remove AgentRun in your ChatGPT settings."}`. Signing in again revokes the sign-in it replaces, and a
  renewal that finishes after a sign-out revokes the tokens it got.

A curl call with the owner's session (the console's cookie: `__Host-agentrun-session` on https) sends this server's own
`origin` and `content-type: application/json` on every write, a `DELETE` with no body too: without them the cookie
does not count, and the server answers `401` ([the console](#the-console)).

```sh
S=(-H "cookie: __Host-agentrun-session=$SESSION" -H "origin: $BASE" -H 'content-type: application/json')
curl -X POST "$BASE/v2/settings/chatgpt/sign-in" "${S[@]}"
curl -X POST "$BASE/v2/settings/chatgpt/sign-in/finish" "${S[@]}" -d '{"redirect_url":"<the address the sign-in tab ended on>"}'
curl "$BASE/v2/settings/chatgpt" "${S[@]}"
curl -X DELETE "$BASE/v2/settings/chatgpt" "${S[@]}"   # 200 {"revoked": true}, or {"revoked": false, "message": "..."}
```

The sign-in is sealed in the store under the seal key, like a saved key. Any process that holds the store and the seal
key (the server, each runner) renews the sign-in, so it is as trusted as the server; the seal key already opens every
sealed key. Signed in, with no provider's key, capabilities
say `models.source: "chatgpt"` and a revision that names no model runs on `chatgpt/gpt-6.1-terra` where the plan lists it.
A run on the plan books its tokens and no dollars (`cost.plan`). Eligible usage in this app uses your ChatGPT plan.
Manage usage in your ChatGPT settings. A sign-in is for the person who runs this server: don't share it or let others
run agents on it.

### On Claude Code's login on this machine

On a server one person runs on their own machine, Claude Agent can run on that person's Claude plan through the Claude
Code CLI's own login. The CLI holds the login and calls Anthropic itself. AgentRun never reads, copies, stores or relays
the login's tokens. It tells the CLI where the login is and asks it `claude auth status`, nothing else. Settings → Model keys
has the row **Use Claude Code's login on this machine**, over these routes:

- `PUT /v2/settings/claude-login` `{"only_me": true, "place": "agentrun"}` turns it on. `only_me` is the owner's word
  that they alone run agents on this server. `place` is where the login is: `agentrun` (the default) is AgentRun's own
  login directory in the data folder, which you sign in once; `machine` is this machine's own Claude Code login, which
  you opt into by name. Its folder is the one the CLI uses: `CLAUDE_CONFIG_DIR` when the server's environment sets it to
  an absolute path, else `~/.claude`. A Claude Code that keeps its login in another folder is found only when AgentRun
  is started with `CLAUDE_CONFIG_DIR` set to that folder. Where the server's environment sets
  `CLAUDE_SECURESTORAGE_CONFIG_DIR` (an absolute path, or empty), the CLI is asked, signed in and run with it, as the
  person's own Claude Code with that variable keeps its tokens: in that folder, or, empty, in `~/.claude` and on macOS
  the Keychain item with no suffix. A server where more than one person can start runs (more than one API token, an
  [API key made for an app](#api-keys-for-your-apps), the API-only profile) refuses it with `403` and one line saying
  why, and a turn-on saved before is dropped when such a server starts. The setting names the machine it was turned on
  for by an id the server makes once in its data folder (`machine-id`, 0600) and reads back on every later start,
  never by the hostname, which on a laptop changes with the network. Two data folders are two machines. A setting
  saved before the id reads as `other_machine` until it is turned on again.
  The login's folders must be the server's user's own: at either place its home, and on `machine` each folder the
  server's environment gives it (`CLAUDE_CONFIG_DIR`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, and `ANTHROPIC_CONFIG_DIR`
  or else `XDG_CONFIG_HOME`'s `anthropic`). Each is a folder that user owns, or one still to make in a folder it owns,
  reached through no other user's link or folder, and writable by no one else; a folder on the way may be open to
  all where the sticky bit is set, as on `/tmp`. Else the turn-on and the sign-in answer `403` in words, no run goes
  on the login, and a setting saved before is kept but not used, the start logging why. A folder its group may write
  in is the user's alone where that group is the user's private one, as the local account files alone say:
  `/etc/nsswitch.conf` takes users and groups from those files only (`files` or `compat` on its `passwd`, `group` and
  any `initgroups` line), and the group is the user's primary group, which no other user has as theirs and
  `/etc/group` lists with no other member and gives no password there (`x`, `!`, `*` or empty), and `/etc/passwd` has
  one account with the user's uid and one with its name, so a umask of 002 under one refuses nothing. Any other group
  (one shared with other users, one that is not the user's primary group, one `/etc/group` lacks, account files with
  a `+` or `-` line, a second account with the user's name or uid, an id with blanks before it, or a switch that also
  asks sssd, LDAP, NIS, winbind or systemd's user records, as the `files systemd` of recent Ubuntu, Debian and Fedora
  installs does, or no switch file: there members can exist that the files do not show), and a folder anyone may
  write in, are refused in words that name the folder, its mode and the `chmod g-w,o-w` that closes it. A group
  `/etc/group` gives a password is refused too, since anyone who knows it may join the group with `newgrp`, and the
  words also name the group and the `gpasswd -r` that removes the password. An `x` there is not refused: it says only
  that the group's password, if it has one, is in `/etc/gshadow`, with the members `newgrp` lets in without it, and a
  server without privileges cannot read that file, so the check does not. A gshadow password or member set with
  `gpasswd` is not seen; remove it with `gpasswd -r` or `gpasswd -d`. The files are read as they are now: a user
  removed from the group keeps it in the sessions they already have open, since a process's groups are set when it
  logs in, so end those sessions before counting the folder as the user's alone. A folder of the login
  still to make is made by AgentRun at the turn-on and before the CLI's sign-in, 0700 whatever the umask, so the login
  the CLI signs in there is not refused after.
- `GET /v2/settings/claude-login` says `state`: `off`, `signed_in` (with the `account` the CLI names: method, email,
  organization, plan), `signed_out`, `no_cli` (claude-agent's first run installs the pinned CLI), `unknown`,
  `other_machine`, or `refused` (turned on and kept, but its folders or the home are refused, `refused` saying why;
  `DELETE` turns it off, and an API key is made only after that). `folder` is the folder whose login the CLI is asked about, and `machine` is this machine's own
  login folder (`machine.source`: `CLAUDE_CONFIG_DIR` or `default`; `machine.credentials`: the server's
  `CLAUDE_SECURESTORAGE_CONFIG_DIR`, when it sets one). `command` is the line that signs the CLI in at
  the login's place, for a terminal on the server's machine; it is empty where the login's folders are refused, and
  `folder` is then the folder as the environment names it. Where the console is on that machine (a server on loopback
  with no public address), `can_start` is true and `POST /v2/settings/claude-login/login` starts the pinned CLI's own
  `auth login`, which opens a browser there. Elsewhere `start_off` says why it never starts, naming
  the public address and the variable it came from (`AGENTRUN_PUBLIC_URL`, a placeholder too, or Render's
  `RENDER_EXTERNAL_URL`) or the address past loopback the server listens on, and the
  console shows it beside the command. It runs with the same variables as `command`, so it signs in at `folder`,
  and the status is read there too, since `auth login` writes the account it signed in to its config dir. On
  `machine` with the default `~/.claude`, the CLI is signed in as the person's own `claude` runs: no
  `CLAUDE_CONFIG_DIR` or `CLAUDE_SECURESTORAGE_CONFIG_DIR`, in their home, so it writes the account in `~/.claude.json`
  and the tokens where their Claude Code keeps them (in `~/.claude`; on macOS the Keychain item `Claude Code-credentials`).
  On macOS the CLI names that item's account by `USER`, so the sign-in, the status check and a run all get `USER` and
  `LOGNAME` set to the user the server runs as (as the system names it, whatever `USER` the server was started with):
  the item is the one the person's own `claude auth status` reads in their terminal, never one under the account
  `unknown`, which a CLI started with no `USER` uses.
  `command` there is `env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR ... auth login`, so a terminal that
  exports either still signs in at that login. env is a program, so the line runs alike when pasted into sh, bash,
  zsh, fish or tcsh; a CLI path holding `=`, which env would read as a variable, goes to `sh -c` as its `$0`. env skips
  a `claude` alias or function of the terminal's shell. A run
  there reaches the same tokens: on macOS with `CLAUDE_SECURESTORAGE_CONFIG_DIR` set and empty, the CLI's way to name
  that item while the run has a config dir of its own; elsewhere with it set to `~/.claude`. On every place, the status
  check never runs the CLI on the login's own account file, which the CLI rewrites on every start whose config version
  is not its own: each check copies `.claude.json` (`~/.claude.json` on `machine` with the default folder, else the
  login folder's), opening the original only to read it, into a folder of its own, gives the CLI that folder as its
  config dir and the tokens as a run reads them, and removes the folder however the check ends. The copy (0600, in a
  0700 folder) leaves out the fields that hold secrets: `primaryApiKey` (the API key an older Claude Code signed in
  with), `env` and every `mcpServers`, whose env and headers hold tokens. Only a regular file of at most 32 MiB is
  copied: a file that doesn't parse as a JSON object, a bigger one, a FIFO or a device is not copied at all, and the
  check never waits on one. A run's config dir has none of them either, so the status says what a run gets. A check
  killed mid-way leaves its folder (`agentrun-claude-status-*` in the temporary folder); a server where the login is
  allowed removes this user's ones as it starts, once the check has ended by the end it wrote in its folder (its limit,
  however long, and 2 s) and 15 s more, or, for a folder with none, once older than twice the check's limit. At its
  limit the check asks the CLI to go (SIGTERM), kills it 1 s later, and waits at most 1 s more for its output, so a CLI
  that ignores the TERM, or a process it started that holds its output open, never holds the check. The status check
  runs in the person's home (the server's `HOME` when it is an absolute path, else the OS's home, read once where the
  server makes the login) on every place, as the sign-in does, and so does a run on the login
  on macOS: the CLI reads its tokens there from the login keychain, which is under that home. So a run there writes the
  CLI's cache and logs under the person's `~/Library/Caches/claude-cli-nodejs`, where they stay; removing that folder is
  safe. `sign_in`
  says what became of that sign-in while the server runs: `waiting` for the browser since `started_at`, `signed_in`,
  `timed_out` (no answer from the browser within 10 minutes, so it was ended and a sign-in page still open can't
  finish), `failed` (the CLI ended without signing in, with its `exit_code`), or `not_started`. A second start ends a
  sign-in that still waits, and so do turning the mode off, a `PUT` that moves the login to the other `place`, and
  stopping the server, which waits for that CLI to exit. A `PUT` at the same `place` leaves it waiting.
  The CLI dies with the server, as a session's CLI does, so a server that is killed outright (SIGKILL, the OOM killer)
  leaves no sign-in waiting on the browser's port.
- `DELETE /v2/settings/claude-login` turns it off. The login stays as the CLI keeps it.
- `POST /v2/settings/claude-login/sign-out` signs out of AgentRun's own login, for a fresh sign-in or another account: it
  ends a sign-in that waits, turns the mode off, runs the pinned CLI's own `claude auth logout` on
  `<data>/claude-login` (which removes its credentials file and, on macOS, its Keychain item for that folder), then
  removes that folder, the login's signed-in note in `claude-login-answers/` and the runner's token reader, whatever the
  CLI said. Each removal stands alone: one that fails is named in the answer and the rest still happen. It answers
  `{ "confirmed": true, "login": <the view, off> }`; `confirmed` false adds a `message` saying what may remain: the
  CLI didn't confirm its own sign-out, or its step failed, named (on macOS its Keychain item may remain), or a file it
  could not remove, by path, or, on macOS, an older Keychain item a sign-in left under the account `unknown`, which
  holds a refresh token and which the sign-out deletes too, could not be removed, with how to delete that item alone:
  its exact service, `Claude Code-credentials-` and 8 hex of AgentRun's folder, to search in Keychain Access, and the
  one `security delete-generic-password -a unknown -s "<that service>"` command. The words never name the bare
  `Claude Code-credentials`, the person's own CLI's item. The CLI's sign-out runs where the folder is already gone too, so a retry after an
  unconfirmed sign-out confirms only where the CLI does. The next turn-on reads `signed_out` and the sign-in starts as
  before. `<data>/claude-login`
  is a folder AgentRun keeps itself: a turn-on where it is a link is refused, and a sign-out that finds a link there
  removes the link alone (and the login's signed-in note), runs no CLI through it, and names what it led to. Runs already going are left as a turn-off leaves them, and fail saying the
  login is signed out at their next read of it. Where each run is a user of its own, a run claimed on the login and
  started while the mode is off is refused at its start, as after a turn-off; the claim checks the login's folder, not
  its account, so a run claimed before Sign out and started after a new sign-in may run on the new account. What Sign
  out does not guarantee for a run still going: where runs stay in the runner's process, the run's CLI holds the login's
  refresh token itself and may write a renewed token pair back into `<data>/claude-login` after the folder is removed
  (nothing removes it again when that run ends), so once such runs end, a turn-on that reads `signed_in` again means
  Sign out again. The runner's own renewal, for
  runs that are users of their own, never writes back to a removed login. This machine's own login (`place` `machine`)
  is the person's: the sign-out is refused (403) with nothing touched, and the words say to run `claude auth logout` in
  a terminal there. The console's Claude login row offers Sign out only while AgentRun's own login is signed in. Its
  Turn on, where the login then reads `signed_out` and the server says the sign-in can start here (`can_start`), also
  starts the CLI's sign-in (`POST /v2/settings/claude-login/login`), which opens the browser; the API's turn-on alone
  never does.

While it is on, a claude-agent run on an `anthropic/<model>` model goes on the login: its CLI gets no
`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` or key, no model proxy runs, and the CLI's sandbox denies its commands
reads of the login. A model named on a gateway or OpenRouter keeps its key, and so does a run started with its own
`model_key`. With no key at all, claude-agent's default
model is `anthropic/claude-sonnet-5-5`. A run whose login is signed out fails at its start and says so. A status check
the CLI outlasts (15 s) is asked once more; still no answer, the run goes on when the same login read signed in within
the last 10 minutes on this machine (at a run's check or in Settings, in the server or in a runner process of its own on
the same data folder, which keeps that time alone per login in `claude-login-answers/`, 0600), else it fails saying the
check timed out. Being on disk, a signed-in answer outlives a restart of the server, and a turn-off and turn-on, for up to
those 10 minutes; a signed-out answer removes it, and a new machine id (`machine-id` made again) leaves it standing for
nothing.
A check where the CLI answered nothing that reads as a status gets the same. Any other failure of the check, such as no CLI at
its path, fails the run at once in the check's own words. It never switches to a key. The run books its tokens and no dollars (`cost.plan`, `on: "claude_code"`), and the plan's own limits
apply. Only a run in a runner place, on the machine the mode was turned on for, goes on the login. A run placed in a
sandbox, or on another machine, uses the keys. The login is the server's user's. Where each run is a user of its own
(the image, `run_isolation: "uid"`), a run on AgentRun's own login folder gets the login's access token alone in
`CLAUDE_CODE_OAUTH_TOKEN`: never the folder and never the refresh token, so its CLI never renews the login. The runner
reads the token from the folder at the run's start and again whenever Anthropic refuses it mid-run, so a renewal the
person's own Claude Code wrote there is picked up. The runner renews the login itself, in the CLI's place: when a token
has less than five minutes left, and after Anthropic refuses one mid-run. It sends the pinned CLI's own refresh request,
holds the CLI's own refresh lock on the folder (so a renewal by the CLI or another runner is taken and nothing is sent
twice), and writes the answer back to the folder's `.credentials.json` alone, atomically at mode 0600, every other field
kept. It holds that lock as the CLI does, by the mtime it set: a lock another holder took over while the runner was
paused is never touched or removed, and the runner sends nothing under it. If the write back fails, the runner keeps the
new pair in memory: each later ask gets its token, sends nothing (the old refresh token is spent and is never sent
again) and tries the write again, under the same refresh lock and after reading the file again, so a newer pair another
holder wrote there is kept. Once that token has less than five minutes left and is still unsaved, the run fails
in words that say the renewal could not be saved and what to fix. A held token Anthropic refuses is never handed again:
the ask fails while the pair is unsaved, and once it is saved the runner renews from it. One ask sends at most one renewal and nothing retries it. A renewal that fails, a refresh token Anthropic refused
included, fails the run at its start in words that say to open Claude Code once to renew it, and mid-run ends the turn
in the same words (or, with no failure to tell, words that say to run the claude CLI once on this login to renew it).
No token is in the runner's log or in any error, and each token handed is cut from the run's journal, messages and rows
as the runner writes them. A command the run's CLI starts can read the token,
as the run's own user can. Under per-run users, a run on this machine's own Claude Code login (`~/.claude`, or the `CLAUDE_CONFIG_DIR` AgentRun was started with) fails at its
claim and says so, and so does any login run while another runner on the same data folder runs its login runs under
the server's user (its CLI renews the folder's login itself), naming that runner. Set `AGENTRUN_RUN_USER=same`, or give
the run a `model_key`.

The mode exists only on a server that listens on loopback (a local install, or one behind a local proxy). A server
bound to any other address, such as all interfaces in a container or on a hosting service, has it off
with nothing to set. `AGENTRUN_CLAUDE_CODE_LOGIN` overrides the default. `off` turns the mode off anywhere. `on` makes
it available past loopback, but a server with more than one API token still refuses it, and so does the API-only
profile. While the mode is off, the row is gone and every route above answers `404` naming its operation. A turn-on
saved earlier is dropped when the server starts, and claude-agent runs on the model keys.

### On this machine's Ollama

Start Ollama (`ollama serve`, or its app) beside your own server and it lists Ollama's models itself, with no key, no
gateway and no restart: `GET /api/tags` for the tags, `POST /api/show` for each one's capabilities and trained context. Each chat model
is `ollama/<tag>` in `harnesses[].models` and `harnesses[].free_models` for pi and for every harness on a wire the
route translates, and the console names it
`<tag> · local (Ollama)`, on a run's page too (from the run's `tokens` usage line, `provider` `ollama` and `model` the
tag), so a run on the default says which model it ran on. An embedding model is left out. A model pulled after the server shows in capabilities
within half a minute (the listing is kept that long, and asked again behind the next answer). A down or stuck Ollama
slows nothing: the listing has 2 seconds in all and follows no redirect. A listing that fails is never kept as one:
past its deadline or with an answer of the wrong shape, the models listed before it stay; refused (Ollama is not
running), none do. Either way Ollama is asked again behind the next answer, so an Ollama that comes back or starts
after the server shows in the answer after that. A run never waits on the listing: one on `ollama/<tag>` asks that model's `/api/show` alone (10
seconds), and a run on any other model, a key's default included, never asks Ollama.

- Where: `OLLAMA_HOST`, read as the ollama CLI reads it. Unset, 127.0.0.1:11434, but only on one owner's own server
  on their own machine, the one `--harness-sign-in` starts on: it listens on loopback with no public address, keeps the
  SQLite store, runs its runs beside it as its own user, and takes one owner and one API token. On any other server
  (shared, `--no-runner`, Postgres, API-only, more than one token), whatever answers on that machine's 11434 is no model
  of the people who start runs there, so unset means no Ollama: name it in `OLLAMA_HOST`. A host alone, or `host:port`, with no
  scheme is plain http, port 11434 when none is given; `http://` and `https://` take their own default ports. `0.0.0.0`
  and `::`, where `ollama serve` listens on every address, mean this machine (127.0.0.1 and `[::1]`). A path is kept.
  Plain http goes only to this machine (loopback); another machine takes `https://`. A refused `OLLAMA_HOST` lists no
  models, and the server's log says why once, at its start (`event=ollama_host_refused`, never the value: a user or
  password in it stays unsaid). `agentrun service install --env OLLAMA_HOST=<host:port>` gives it to the service.
- Context: each request is Ollama's own `/api/chat`, streamed, with `options.num_ctx` the least of 65,536, the model's
  trained context (where `/api/show` names one) and `OLLAMA_CONTEXT_LENGTH` (where the server's environment sets it to a
  whole number above 0, as a person short of memory does for Ollama itself). The model's context window here is the same
  number, so pi compacts before Ollama would cut the prompt. `agentrun service install --env
  OLLAMA_CONTEXT_LENGTH=<tokens>` gives the limit to the service.
- Thinking: a model whose capabilities include `thinking` has its reasoning split out by Ollama. For any other, an
  answer that opens with `<think>` has that part as thinking up to `</think>`, the split Ollama makes for a thinking
  model, so the tags never reach the answer.
- Tools: a model whose capabilities include `tools` takes them natively. Any other takes them as text: the tools are
  described in its prompt, and a call written in its answer comes back as a real call.
- Cost: $0, booked as a known cost. Its requests never count toward the server's [limit on free
  requests](#a-limit-on-free-requests): there is no shared quota behind them. An agent's own `max_requests` counts them,
  with its other free requests, so a run on Ollama that keeps calling tools still stops there.
- Harness: pi, and every harness on a wire the route translates. Those wires are Anthropic's Messages (claude-agent,
  Goose, a harness module on it) and OpenAI's Responses (codex, opencode, a harness module on it). Their requests go
  through the same translation as pi's: the same `/api/chat`, `num_ctx`, tools and cost. A Messages client's token
  count (`/v1/messages/count_tokens`) is answered there without asking the model, an answer it asks for unstreamed
  comes back whole (or as a 500 error with words when part of the stream doesn't read), and every model id it sends
  (Claude Code's small model too) runs the one tag. claude-agent turns its own tool search off on these models.
- On OpenAI's Responses, each request is the whole conversation: `store: true` and `previous_response_id` are
  refused, since nothing is stored here. Function tools only: a custom (freeform) tool such as Codex's `apply_patch`
  grammar, `local_shell` and `web_search` are refused with words, never dropped, and codex offers no live web search
  on these models. A `tool_choice` that forces a call (`"required"`, or one naming a function) is refused too: Ollama
  can't be made to call a tool. `"auto"` and `"none"` are taken. `text.format` `json_schema` is Ollama's own `format`
  (the answer held to the schema; `json_object` to any object), refused beside tools sent, since a model held to it
  can't call one. `temperature` and `top_p` reach Ollama's options; `reasoning.effort` turns a thinking model's
  thinking on, `"none"` off. An effort or a format the route doesn't know is refused. `parallel_tool_calls: false` gets
  an answer's first call alone, and the calls it drops are logged by tool name. A request streams only with
  `stream: true`; one that names no stream is answered whole. Replayed reasoning, OpenAI's encrypted reasoning
  included, is dropped, not refused. An answer cut at its output limit ends `response.incomplete` with its usage, so it
  is booked and codex ends the turn rather than asking again. Every model id the client sends (a title or compaction
  request's too) runs the one tag. codex and opencode are given the model's window as the route runs it (its `num_ctx`,
  at most 64k), so they compact before Ollama would cut the prompt, and its output ceiling (half that, at most 16,384).
- Cloud models: an Ollama cloud model (a `-cloud` tag, with `remote_host` and `remote_model` in `/api/tags` or
  `/api/show`) runs on ollama.com, not here, so it is never listed: never local, never $0, never the default.
- Default: with no model key held (and no `AGENT_MODEL`, ChatGPT sign-in or gateway), pi and every harness on a wire the
  route translates run on the first model Ollama lists that calls tools. Any key wins. A model without tools is pickable, never the default. Ollama lists the model
  pulled last first, so pulling one can change that default, and a saved agent that names no model follows it. Name the
  model (`ollama/<tag>`) to pin it.

`inkling-2-mini` (Ollama 0.40.17 or later) is the model to try first. Under `--faux` or `AGENT_MODEL_BASE_URL`, Ollama
is never asked.

## Tools

A revision names its tools from one closed table (`src/tools.ts`): each name is how the run's process binds it and the
variables of this server's environment it needs. Nothing outside the table can be named, and no tool is loaded from
anywhere else. `GET /capabilities` lists every one in `tools`, `available: true` or `false` with the variables it is
`missing` (their names, never their values), `nodes` for whether a workflow's model node may name it, and `calls` for
whether a workflow's `call` node `via: "tool"` may run it. A run of a
revision that names a tool outside the table, or one whose variables are not set, is refused before it starts (`409
agent_not_runnable`, with `details.unbound` and `details.missing`).

| Tool | What it does | Needs | A workflow's model node may name it, a call node run it |
| --- | --- | --- | --- |
| `read` | Read UTF-8 text in the run's `work/` on a workflow model node (see below). An agentic run can read a file in `work/` and, in a box, also an image (png, jpg, gif, webp, by its bytes) at any absolute path in the box, such as one rendered to `/tmp`, read through the box and never from the host | nothing | yes, no |
| `write` | Write a file in the run's `work/` | nothing | no, no |
| `edit` | Edit a file in the run's `work/` | nothing | no, no |
| `bash` | Run a shell command in the run's box, from its `work/`: pi's `{command, timeout?}`, 120 s when the call names no timeout and at most 600 s (a longer one runs at 600 s and says so; longer work is `bash_background`) | an agentic definition whose place is a sandbox ([Sandbox](#sandbox)), or one on the runner in Mode 2 (Archil's serverless exec, at most 295 s) | no, no |
| `bash_background` | Start a shell command in the background in the run's box, from its `work/`, and answer its id at once: `{command, tty?}` in, `tty: true` for a terminal. Its stdout and stderr go to `work/background/<id>/output.log`, the first 16 MiB; at most 8 run at once ([background processes](#background-processes)) | an agentic definition whose place is a sandbox | no, no |
| `bash_output` | Read a background process's output from a byte offset: `{id, offset?, max_bytes?}` in (at most 48 KiB a call), its state, exit code, the log's size and the next offset out | an agentic definition whose place is a sandbox | no, no |
| `bash_input` | Write to a running background process's stdin: `{id, text, close?}` (at most 64 KiB a call) | an agentic definition whose place is a sandbox | no, no |
| `bash_signal` | Send a background process's group `TERM`, `INT` or `KILL`: `{id, signal}` | an agentic definition whose place is a sandbox | no, no |
| `bash_list` | List the run's background processes: id, state or exit code, output size, start time and command | an agentic definition whose place is a sandbox | no, no |
| `ask_person` | Ask the person who started the run; the turn ends until a message answers | nothing | no, no |
| `web_fetch` | The built-in web fetch: one web page from a public host. Its engine is Firecrawl's scrape where the server holds a Firecrawl key (the default, `auto`), else Parallel's extract where it holds a Parallel key, else keyless Firecrawl, with the guarded direct fetch behind each, or the guarded direct fetch alone where `kernel` is picked ([search and fetch](#search-and-fetch)), a part at a time: `{url, offset?, max_chars?, objective?}` in (`objective`, what the page is read for, is passed to the run's Web; with no classifier in the run it changes nothing), a Page out, `{ok, url, status, title, text, chars, truncated?, original_chars?, beyond_read?, offset?, next_offset?, html_chars?, cut_bytes?, converted?, links, links_omitted?, links_truncated?, via, parallel?, refused?, error?}` | nothing (`PARALLEL_API_KEY` for Parallel, one billed extract a page a run) | yes, yes |
| `web_search` | The built-in web search. Its engine is Firecrawl where the server holds its key (the default, `auto`), else Parallel where it holds that key, else keyless through Firecrawl (keyless Exa behind it), or through the provider picked ([search and fetch](#search-and-fetch)): `{objective, queries?, n?, after?}` in (`query` is deprecated: a model's call must give `objective`, which the schema requires; a workflow call node's `{query}` alone is still searched as the objective and its one query; `after`, `YYYY-MM-DD` in UTC, keeps only results published on or after that day, a result with no known date kept), `{provider, objective, queries, after?, results: [{url, title, snippet, published?}], text?}` or `{error}` out | nothing (`FIRECRAWL_API_KEY` for Firecrawl, `PARALLEL_API_KEY` for Parallel) | yes, yes |
| `web_save` | Download one file from a public URL into the run's `work/` and keep it there, for a link that expires (a generated image, audio or video): `{url, path}` in, `path` relative to `work/` and a bare name under `media/`; `{ok: true, path, bytes, content_type, duration_s?, url}` or `{ok: false, url, refused \| error}` out, `duration_s` its length in seconds when it is audio or video whose bytes give it (below). Never overwrites | nothing | no, no |
| `fal` | Make one fal job (an image, a video, audio) through the model gateway at `AGENT_MODEL_BASE_URL` on the run's own model key, or, on a server that names no gateway, on fal with the server's own `FAL_KEY`, on one of the agent's models (`tool_settings.fal.models`, ids alone), at the operator's price for it on the gateway (`AGENT_FAL_PRICES`) or fal's list price for its input on `FAL_KEY`: `{model, input}` or `{model, request_id}` in; `{ok: true, request_id, usd, files: [{path, bytes, content_type, duration_s?, url}], result}` (`usd`: the price this server booked for the job, the gateway's stated charge or else the price it held it at, 0 for a job whose price could not be worked out and whose charge the gateway did not state; the run's bill for it can be higher where a margin is added), `{ok: false, pending: true, request_id}` or `{ok: false, refused \| error}` out, each output saved under `media/` as `web_save` saves ([fal on the model gateway](#fal-on-the-model-gateway)) | `AGENT_MODEL_BASE_URL` or `FAL_KEY` | no, no |
| `browser` | A hosted browser, Browserbase's or Kernel's, on pi-browser's durable adapter: `snapshot`, `run`, `screenshot`, `browser_read`, `browser_release`, `browser_relaunch`, `browser_downloads` and `browser_upload` (into and from the run's `work/`); Kernel keeps no downloads, so a run on Kernel has no `browser_downloads` | `BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID`, or `KERNEL_API_KEY` | no, no |
| `monid:<provider>/<endpoint>`, `monid:<provider>/*` | One monid endpoint, or every endpoint monid lists for a provider (at most 50), each pinned at the save and run as a tool of its own, paid per call from the monid wallet: `{body?, queryParams?, pathParams?}` in, the run's `output`, `price` and `cost` out ([monid](#monid)) | `MONID_API_KEY` | no, no |
| `pdf_pages` | A workflow call only: `{path, maxPages?, dpi?}` in, `{name, pageCount, dpi, pages: [{page, image}], text}` out. Draws a document's first pages (3 by default, at 110 dpi) as PNGs under the run's `work/pages/<stem>/<dpi>/` (`<stem>`: the document's path below its directory made one name, with a short hash, so two documents of one file name never share pages), the dpi lowered so a page's long side is at most 1568 px, with its text (`pdftotext`, cut at 20,000 characters). A PNG or JPEG passes through as one page, scaled down to 1568 px. `path` is under `--documents` or the run's `work/`, never outside | `pdftoppm`, `pdftotext` | no, yes |
| `llm` | A workflow call only: `{prompt, system?, maxTokens?, tier?}` in, `{text, model, usage, cost_usd}` out. One completion on the run's model of the tier (`default`; a tier the state fills in, such as `"{requestedTier}"`, may be any of the three, and a tier with no model fails the call), no tools and no loop; `cost_usd` is null when the model has no price, never 0 | a model | no, yes |
| `subagent` | pi only (Codex and Claude Code have [sub-agents of their own](#codex-and-claude-code-sub-agents)): `{prompt, tools?, model?, effort?}` in, the child's last text out, bounded like a host tool's result. Runs a fresh conversation whose whole task is `prompt`, with `tools` a subset of the agent's own (by catalog or session name, MCP tools and `bash` included; absent, none), on the agent's own model or the tier `model` names (`fast` or `strong`: the definition's `model_tiers`, else `AGENT_MODEL_FAST` / `AGENT_MODEL_STRONG`, else the agent's own model) ([subagents](#subagents)) | a pi run | no, no |

`bash` and the background tools run only in a box: a runner agent, and a workflow, get no shell on this machine (see [Safety](#safety)). In a
sandbox place `read`, `write` and `edit` run in the box too.

**Questions with choices.** An agent can call `ask_person` with a single `question` as before, or with
one to four `questions`. If it sends both, the single question comes first. For example,

```json
{
  "questions": [
    {"question": "Where should the files go?", "header": "Files", "options": [
      {"label": "Move", "description": "Put them in the archive."},
      {"label": "Stay", "description": "Leave them in the current folder."}
    ]},
    {"question": "What should the folder be called?"}
  ]
}
```

Each question can offer two to four distinct, single-line labels. Use `multiSelect: true` to allow several picks.
An option can include a `description` and, for a single choice, a `preview` for comparison. A person can always
write an answer, so leave “Other” out. A question with unusable choices stays open for a written answer.
An option lists omitted descriptions or previews in `left_out`.

Calls in one model reply share a wait. Only the first four places can offer choices. The wait holds 48,000
characters, dropping previews from the end first, then choices. The run shows the whole list in `pending.questions`
and a text version in `pending.question`. A waiting row shows its call’s questions, their zero-based starting
place `first` and the total `of`. Run lists show the choices for one complete single-choice question without
previews. Otherwise they give `question_count` for a structured wait. In both cases `first_question` gives the first
question’s words without numbering or labels.

When `pending.questions` is present, send `answers` to `POST /runs/{id}/messages` with the run’s
`pending.asked_at` as `question_asked_at`. For example,

```json
{
  "question_asked_at": "2026-01-01T12:00:00.000Z",
  "answers": [
    {"question": 0, "picked": ["Move"], "note": "Keep the originals."},
    {"question": 1, "text": "Archive"}
  ]
}
```

Use the zero-based place and exact labels shown. A note goes with a pick. Only a multiple-choice question
accepts both picks and free text. Omitted questions remain unanswered in the agent’s reply. The message row
keeps the answer fields. A stale answer gets `412 question_not_pending`. An answer grants no tool approval.
To answer in one message as before, send `content` alone or with `question_asked_at`.

The row of a message that stands after such a list of questions, before the agent goes on, carries the round’s total
`of` too, whether or not a choice is shown with them, and also when the answer is `content` alone or a trigger’s
message. A message sent with `answers` always has it.

**Reading an attachment in a workflow.** Add `"tools": ["read"]` to the model node that needs the file.
Attach it with `file_ids` when starting the run and pass its path in the node's state. For example, the model
calls `read` with `{"path":"inputs/notes.txt"}`. A grant on another node or the definition alone gives it no access.
The tool can read any UTF-8 text file up to 65,536 bytes in this run's local or remote work folder. It cannot
write, follow symlinks or read from the server's documents folder. Absolute paths, `..`, missing files, binary data
and larger files return errors without partial text. The read's timeline and trace show the path and byte count.
The model receives the text and can quote it in its answer.

**The web and the browser are on by default.** Every agentic run gets `web_search`, `web_fetch` and `browser` whether
its definition names them or not, on every harness (pi, codex, claude-agent), existing agents included, at their next
run: nothing is written into a saved definition. `GET /capabilities` marks each `by_default: true`. They are the
server's own web tools, on the providers Settings → Tools picks for them, never a catalog's. A paid search or page read
books on the run's ledger and is held to its cap as a named grant's is, and a run that never reads the web spends
nothing on it. Each is decided as the browser is, below, and turned off the same way, with its own name
(`"tool_settings": {"web_search": {"permission": "deny"}}`; a template package says it in its `tool_policy`,
`web_search: deny`); one the run can't be given (a provider picked `off`, or
picked with no key) is left out, its run's launch keeping why. An agent that grants a Monid endpoint doing one's
work (a Monid search or research endpoint, or a page read) keeps that endpoint, and its run gets no default built-in
tool for it (the launch says which grant does its work); naming `web_search` or `web_fetch` still runs the built-in
tool in that endpoint's place. An agent moved here from a source (source sync's Move) gets a deny for each default
tool its source did not allow, so the move never widens what it could do.

The browser, like them, is decided once at the run's start and kept in its launch: the run gets the browser where an
agent that named it would run it here (the server holds a browser key, the agent's place takes it, its harness binds it),
and starts without it otherwise, its record saying why (`GET /runs/{run_id}/browser` answers `off` with that `reason`),
never refused for a tool its agent did not ask for. A session opens at the browser's first call, so a run that never
browses spends nothing on it. To turn it off for an agent, set its permission to deny
(`"tool_settings": {"browser": {"permission": "deny"}}` in its definition); for every agent, deny it in the server's
tool settings (`PUT /settings/tools` with `{"browser": {"permission": "deny"}}`); for one run, start it with
`"tool_settings": {"browser": {"permission": "deny"}}` (`POST /agents/{agent_id}/runs` or `POST /runs`, deny only), which
that run reads as its definition's deny, its record saying why, the stored definition unchanged
(`capabilities.features.run_tool_denies`). An agent that names `browser` keeps the
explicit grant: a save warns where the server has no browser key, and a run is refused (`409`) until it does. A
workflow's model nodes never get it, and an agent whose computer is a browser drives that browser instead. An agent in
a box gets it too: the runner opens it beside the box, and what it files lands in the run's folder at `/workspace`.

A call tool that fails on its own (an unreadable PDF, a model's refusal) fails its call node; inside a `map` with
`onItemFailure: "collect"` it fails that item, and the other items go on. A cancel or the node's deadline still
stops the run.

`web_fetch`'s direct fetch reaches public hosts only, through pi-browser's guard (`publicFetch`): each redirect hop is
resolved, every address it resolves to is checked, and the connection is dialled at the address checked, so a
loopback, private, link-local, carrier-grade or metadata address (`127.0.0.1`, `10.x`, `169.254.169.254`, `fc00::`,
`::ffff:127.0.0.1` and the like), a name such as `localhost`, a public name that resolves to one of them and a
redirect to one are all refused, as is any scheme but http(s). A URL on a port other than 80 or 443, or longer than
4,096 characters, is refused before the guard is asked. A body is at most 5 MiB and a fetch at most 30 s. A Page holds
a part of the page's text: about `max_chars` characters from `offset` (20,000 by default, at least 200, at most
50,000; a quote or a line break counts two, as the JSON answer holds it, and a part holds one character at least, so
it always advances), its length as `chars`. A part that is not the whole page says so: `truncated` while more follows,
`next_offset` where it begins, `original_chars` the page's whole length where it is known, and for an agent a line
after the JSON says which characters these are and the call that reads on. A page whose HTML is longer than 1,000,000
characters (scripts and styles aside) is cut before it is read: every part gives `html_chars`, the page's whole
length, and no `original_chars`, its text is the start of the page, and the last part's line says `The page was cut at
1,000,000 characters of HTML before reading; the rest wasn't read.` `converted: "text"` says the text is the page's
plain text, its conversion to markdown having run out of time. A page is read to its first 1,000,000 characters: an
`offset` at or past them is refused, and the last part a read reaches of a longer page has `beyond_read`. A page
fetched directly whose body is over 5 MiB is read to its first 5 MiB, never refused for its size: every part gives
`cut_bytes`, its text is the start of the page, and the last part's line says the rest wasn't read. A page fetched
directly whose host reset the connection before closing it gives `cut_reset` on every part, and the last part's line
says the page may end early; no line points at `web_save` for it, whose file would read the same reply the same way. Of
a page some of which web_fetch can't reach (its body or HTML cut, its text past 1,000,000 characters), each part that
shows it says so,
and on a run granted `web_save` the line says to save the whole page as a file with it and read that file. The links,
absolute http(s) only, each once without its fragment, are the page's link targets and the URLs written out in its
text (a JSON body's: those of its string values, so an API's `url` or `shortlink` field is one; an XML body's, an Atom
or RSS feed's, read with its entities undone, so an entry's `<link href>` is one); an HTML page fetched
directly gives its link targets alone. They come with the part at offset 0: at most 200, in 20,000 characters, with
`links_omitted` counting those left out. An HTML page fetched directly with more links than its reader resolves (20,000,
or 4,000,000 characters of links) adds `links_truncated: true`: the links and the count are then of its first links. A page is fetched once a run, at the first call for its URL, through either provider, and the
run keeps what it read of its last 8 pages by the URL asked for: every later part of that URL comes from it, with no
request, so a page's parts are always one read's. Through Parallel that is one billed extract a page a run, asked for
its first 1,000,001 characters (the extract has no offset: its text always starts at the page's start). A refusal or a
failure is a Page with `ok: false` and `refused` or `error`, never a thrown error: an agent reads why, and a workflow
can branch on it. An agent gets the Page as JSON text; a workflow's `call` node `via: "tool", tool: "web_fetch"` gets
it as its output (`args: {url, offset?, max_chars?}`, 50,000 characters of text by default, `out` a schema of that
shape). A call node naming a tool the table cannot run that way is refused before the run starts (`409`).

`web_save {url, path}` downloads one public file through the same guard (pi-browser's `publicDownload`, the same hop
loop), at most 200 MiB in at most 10 minutes, into the run's Workspace (a bare name goes under `media/`), so `..`, an
absolute path and a link are refused, and a path already in use is refused, never overwritten. The file is written once,
after the whole download, so a failed one leaves nothing. An image, audio or video is saved only when its bytes, the
declared type and the path's extension agree (`media/card.png`, never `media/card`); audio is mp3, wav, Ogg (Opus
among it, saved to an `.ogg` or an `.opus`), m4a, FLAC or AAC in ADTS frames. Any other type is saved only to a path whose
extension names the declared type. A saved mp3, wav, mp4 or m4a answers its length in seconds, `duration_s`, read from
its bytes (`media-duration.ts`); other files answer none. It makes no paid request and is never run again after a crash.
Only an agent that names `web_save` has it; no workflow node or call node may name it.

#### A workspace media program

A backend can start a media program for a workspace without first creating an agent. On an API-only
server check `features.inline_media_program` in `GET /v2/capabilities`. Send `POST /v2/runs/media`
with the server token, `AgentRun-Workspace`, an `Idempotency-Key` and these JSON fields:

- `run_id` (a reserved UUIDv7), `input` (an object), `model_key` (the gateway key for this run)
  and `max_cost_usd` (the run's spending cap).
- `media_program` with `version: 1`, `language` (`javascript` or `python`) and `code`. The program
  runs in the script jail. It can send selected files to fal.
  It makes at most 64 media calls: each `media.list`, `search`, `upload`, `run` and `save` counts as one.
  Its script may take 180 seconds in all, waits for a model apart. Going over either limit ends the run with
  `media_failed`, and files saved and jobs charged before it stay as they are.

The server builds a fixed definition granting fal. Its internal reference and revision never appear in
the workspace's agent list. The program runs under the supplied cap. Follow the returned run ID as
for any other run, including `GET /v2/runs/{id}/usage`. If the answer is lost, send the same request
with `AgentRun-Replay-Only: true` and an empty object to look up the run without starting it again.

#### fal on the model gateway

`fal {model, input}` makes one fal job through the model gateway the run's model requests go to (`AGENT_MODEL_BASE_URL`,
which serves fal's submit under `/fal-submit`, its request routes under `/fal-requests` and its pricing under
`/fal-pricing`), on the run's own model key (`model_key`): this server holds no fal key and sends none. The gateway
holds the fal key, charges the run's key for the job, and bills it beside the run's model requests. A run with no model key of its own makes no job, and no key of the server's
is used in its place.

- **The agent's models.** An agent lists its models in its own tool settings,
  `definition.tool_settings.fal.models`, as ids (`["fal-ai/flux/schnell"]`). On the gateway, a model not listed makes a
  job when fal's catalog has it, even if the job has no quote. An agent that sets
  `definition.tool_settings.fal.only_listed: true` holds its fal tool to the listed models alone, on the gateway too: a
  model it does not list is refused unsent and fal's catalog is never asked. A save keeps it, and an export writes it
  as the package's `tool_policy.fal.only_listed`. On a server's own `FAL_KEY` the listed models are the only ones either
  way. Each id reaches its own route alone (`/fal-submit/<model>`): an id with `%`, a dot or empty segment, a query or a
  trailing slash is refused.
- **fal's prices.** An agent never prices a job. On the gateway, each job is held at fal's list price for its own input,
  as on a server's own `FAL_KEY` (below): the unit price read at `GET <gateway>/fal-pricing?endpoint_id=<model>` on the
  run's key (fal's pricing API's answer) and kept 5 minutes, the units read from the input.
  When estimates are enabled, a job whose input leaves its units unknown can use a worst-case price.
  The bound is
  fal's unit price for the model times the most its own input schema (fal's OpenAPI for it) lets one job make. Billed by
  a length of output (seconds, minutes, hours, "5 seconds"), the longest its `duration` takes (its enum's largest, or its
  maximum; with shots, as Kling v3's `multi_prompt`, their sum where it is longer), in whole units; per image, video,
  audio, generation or request, the most outputs its count fields allow (`num_images`, `num_samples`, `max_images`, ...,
  multiplied; 1 where it has none); per megapixel, that many images at the largest `image_size` it takes. Each times
  the most outputs. Its words start `estimated:` and name that worst case.
  `AGENT_FAL_ESTIMATE=off` skips this bound. If no quote is available, the job still goes through the usual
  budget check. It holds up to $3 while running and needs at least $0.01 of room under a cap. The gateway can
  still state a charge. With no quoted or reported price, usage shows an unknown cost and the cap counts
  the hold. On a server using its own key, fal bills the server separately. The runner logs `fal_unpriced`
  with the model id and why: `no_price_read`, `no_table`, `unit_unknown` or `input_not_countable`.
  Session endpoints and the two OpenRouter
  video routers remain excluded from unpriced submission. A model fal bills by its token usage (its pricing API
  states it in "units" at $1, a dollar of usage known only after the job; Nano Banana 3) is quoted before it is sent
  from the per-token rates fal publishes on its page: per image, its resolution's image tokens, a cap on its thinking
  for its thinking level and its input, times its images. Where search or extra generations leave the
  exact price unknown, the admission estimate is twice the list estimate. An unlisted tier uses the highest
  known rate and an unreadable duration uses the model's maximum when available. These estimates reserve
  room only. A reported charge stands in full. For one more release the operator may still set
  `AGENT_FAL_PRICES`, a JSON object of fal model id to the USD of one job (`{"fal-ai/flux/schnell": 0.003}`), each above
  0 and at most 100: a model it names is held at that price, and a list that does not read refuses every job.
- **The price of a job, for a backend.** `POST /v2/fal/quote` (`{endpoint, input, price: {unit, unit_price}}`) answers
  what this server's pricer makes of one job at a fal unit price its caller read: `{usd, unit, units, words}`, or
  `{unpriceable}` with why. It is the hold a server on its own `FAL_KEY` puts on that job at that price. Only the server's
  own token reaches it, sent for no person and in no workspace; it holds no fal key and stores nothing. An API-only
  server serves it, and the list of models it can price (`GET /v2/settings/fal/models`, below), to that token too, so
  a backend's catalog offers only the models a job of can be priced.
- **The shape before.** A definition or a package that still writes `{"<id>": <USD>}` reads for one more release, as its
  ids alone: the prices are not used, and the save answers a warning on `definition.tool_settings.fal.models`. Nothing
  stored is migrated. A save also warns of an operator price list that does not read.
- **The models to pick from.** `GET /v2/settings/fal/models` (`agentrun local list-fal-models`) lists priced models
  alone, read-only, and takes no price. On the gateway and on a server's own `FAL_KEY` alike it is a short featured order, then fal's public catalog of image, video and audio models
  (read with no key, searched with `q`, narrowed by `category`, paged by `cursor`), of models serve can price: each
  marked `priced_by` `length` (the input that sets the length fal bills is known) or `count` (priced only where fal bills
  it per image, megapixel, audio or 1000 characters). A video model with no known length input is not listed.
  On a server's own fal key, the listing checks up to six uncached video schemas per page for a duration field.
  If a check fails or more models await a check, the response includes a `note`. Repeat the same query and cursor
  to retry that page, even if it was empty. The `next_cursor` continues to the next catalog page. Each job
  is priced at fal's list price for its input when it is made, so no price is shown. On the gateway, while the operator
  sets `AGENT_FAL_PRICES`, a model it names carries its price of one job and its other models follow on a first page; a
  list that does not read offers none and says why, and a catalog fal does not answer leaves the operator's models alone.
  With neither route, it lists none.
- **One call.** The submit goes to the model's route (`/fal-submit/<model>`). Its status and result are read on its app's
  request routes (`/fal-requests/<owner>/<app>/requests/<id>`), built from the model and the request id, never from the
  URLs fal answers. For one release, a gateway whose `/fal-submit` answers 404 gets the submit once more on its older
  queue route (`/fal-queue/<model>`), and that job is read there (`/fal-queue/<owner>/<app>/requests/<id>`).
  Every request carries the run's key, and a redirect is an error, never followed. Each image, audio or video file the
  result names (at most 16) is saved under `media/` through `web_save`'s guard, and the key never goes to fal's file
  host. Any other output (a JSON file, a 3D model) is answered unsaved with its URL, for `web_save` to save.
- **Failed results.** When fal returns an error for a submitted job, use `request_id` to identify it and check the run's
  settled usage for the final charge. A host can credit the submission after the error. The tool reports
  `billable_units` when fal supplies a count, including zero. An unknown count is `null`.
- **Playing a generated voice.** When the run already has the fal tool, its own gateway key and a paired
  K151 with voice playback enabled, Code Mode can use a requested WAV without a second upload. For a fresh
  `audio` or `audio_file` result on fal storage, pass the matching `job.files[i].path.split("/").pop()` as
  `voice_file` to `computer_wasm_run`. Use mono PCM16 at 8 or 16 kHz, at most two seconds and 66,000 bytes.
  The compiled module with the voice must still fit in 16 KiB.
  The runner remembers the last eight gateway submissions and up to eight WAVs during this claim.
  It checks a private copy against its SHA-256 digest and never opens a media path for playback.
  Kept files, direct fal jobs, unrelated request IDs and previous claims cannot supply voices.
  An upload with the same basename makes the selection ambiguous. If unavailable, ask for a compatible
  upload. Do not resubmit a paid job to recover a voice.
- **Long jobs.** A job still running after 10 minutes answers `{ok: false, pending: true, request_id}`. A call with
  `{model, request_id}` collects it with no new submit and no new charge.
- **Booked once.** The submit is a paid step on the run's ledger. The run's cap holds the job's price before it is sent
  and refuses it unsent in the cap's words when it does not fit. For a priced job it settles, when the gateway takes the job, at what the
  gateway's answer says it charged the key (`x-litellm-response-cost`), else at the hold; at nothing when the gateway or fal refuses it (a 4xx, such as a spent key budget, which also ends the call in
  words), and at its hold when its answer is lost, in which case it is never sent again. A submit waits up to 190 s,
  past the gateway's own wait on fal. A gateway that sent the job but lost fal's answer says so (202, error type
  `fal_answer_lost`): the job may have run, so it is charged (at the gateway's stated cost, else the hold), never sent
  again, and the call says its result was lost. Its usage line is fal's
  `tools` line marked `on_model_key`, and `cost.tools_usd` leaves it out: the gateway has billed the key for it, so a
  caller that bills the key's spend has billed it already.
- **Crashes.** A call a crash cut off is answered interrupted and never sent again.
- **No gateway: the server's own fal key.** A server that names no `AGENT_MODEL_BASE_URL` runs the same job straight on
  fal's queue (`https://queue.fal.run`, the same model, status and result routes) with its own `FAL_KEY`, as fal names
  it (`Authorization: Key ...`): a self-hosted server's own fal account, as with any provider. The agent's models hold as
  above; each job is held and booked at fal's list price for its own input, read from fal's pricing API on the server's
  key, and `AGENT_FAL_PRICES` is not read. The job is an ordinary paid tool step, not marked `on_model_key`, so
  `cost.tools_usd` counts it. A server that names a gateway never reads `FAL_KEY`, not even when the gateway it names is
  not one a run's key may go to: each job is then refused unsent. So a hosted server never reaches fal on a key of its
  own.

Only an agent that names `fal` has it; no workflow node or call node may name it. A package names its models in
`tool_policy.fal.models` ([templates](templates/README.md)), which apply writes as the agent's `tool_settings.fal.models`,
and `tool_policy.fal.only_listed` beside them as `tool_settings.fal.only_listed`.

On another harness, every host tool's result reaches the model within the host's bound of 120,000 characters
(`HOST_RESULT_MAX_CHARS`, `@parcha/agentrun-kernel`): the kernel's tool bridge cuts a longer one, its start with a line
saying where it was cut, and flags the call `truncated`. Each CLI adapter tells its CLI to pass a result that long to
the model whole: the Claude Agent CLI would otherwise save a result past 50,000 characters to a file and tell the model
to read it, which a run's confinement refuses, Codex keeps only the ends of a result past 10,000 tokens, and OpenCode
would cut one past 2,000 lines or 51,200 bytes and save the rest to a file the session has no tool to read. A
`web_search` answer past 100,000 characters leaves out its least relevant results, `omitted` counting them.

### Finding and calling the run's tools

A run lists every tool to the model in full until its catalog tools (an MCP server's, a monid one) pass 20
(`DEFER_CATALOG_OVER`, `defersCatalog` in the kernel). Then they are deferred: not listed, found with `tools_search` and
run with `tools_call` (built-ins and pi's own tools are always listed). Under 20, there is no search or call: they
would find tools the model already has, at about 640 tokens on every request. Claude Code defers MCP tools itself (its
ToolSearch), so it is offered neither of the two; Codex has them. The server makes one
decision for every harness (`SessionSpec.deferCatalog`: past 20, with both `tools_search` and `tools_call` allowed), and
Claude Code's adapter turns its ToolSearch on exactly then (`ENABLE_TOOL_SEARCH`, `claudeToolSearch`). `codemode` is
offered on every run, in JavaScript and Python. A Codex run on a model Codex runs its own code mode for (one its pinned
catalog marks code-mode only: gpt-6-luna, gpt-6.1-sol, ...) calls every tool from a JavaScript script of Codex's own,
which has no Python, so its `codemode` takes Python alone (`language: "python"`, a script in any other language refused
with nothing run): a script of Codex's calls it as it calls any other tool. A Codex run on any other model (gpt-6.1-terra,
gpt-6.2-sol, a route's model) has no code mode of Codex's, and gets `codemode` in both languages as every other harness
does (the adapter's `ownCodemode`). A run with the web or the browser is told in its system prompt (# Running code) to
run code only with its own tools, never by pasting it into a website or an online compiler. Each of the three has a tool-settings key of its own, allow by default: set to `deny`,
it is not offered at all, and a call to it is refused. A deny of `tools_search` or `tools_call` therefore lists every
tool in full, on Claude Code too, where its ToolSearch is off. Settings → Tools lists the three (in
`capabilities.tools` with `meta: true`), each allow or deny; no agent grants them, so the agent editor does not offer
them. None of them goes around the run's tool settings:

- `tools_search {query, limit?}` ranks the run's tools by what they do and answers each match's name, description and
  input schema (8 by default, at most 25). It finds only tools the run may call: never one set to deny, and never these
  three.
- `tools_call {name, args}` calls one of the run's tools by name. The call is the tool's own: it is asked about at the
  gate by that tool's name, and recorded and booked under `<callId>/call`. An ask parks the run, a deny refuses it in
  the gate's words, and a name the run has no tool by (or one of these three) is refused in words with nothing run.
- `codemode {script}` runs a JavaScript script (the body of an async function) in a QuickJS sandbox. Its
  `await tools.<name>(args)` calls are each the tool's own call, under `<callId>/s<n>`, answered one at a time. A tool is
  named as `ALL_TOOLS` gives it; the description shows the first three (`tools.<name>`) and says to leave off the prefix
  a harness shows in the model's own tool list (`hands_`, `mcp__hands__`). The
  sandbox has the tools and nothing else of the run: no environment, key, file, network or timer. On a run with no
  shell (no `bash` among its tools and no computer bound to scripts, as on a run with no computer), its description says
  a script is where the run computes (JSON and CSV, sums and groups, dates, text, a tool called once per item of a
  list), and where `read` and `write` are the run's tools, that a script reads and writes the run's folder through
  `tools.read` and `tools.write`. A tool's image (a
  screenshot) reaches the script with its pixels: `image(shot)` shows it to the model, and a returned one is the
  answer's image, its data never in the answer's text. A script runs at most
  10 minutes in 256 MiB. A call that needs approval parks the run, and the script follows Codex's rule. Once a person
  answers, the script runs again from its start, and the calls it already made answer from their records. The parked
  call runs once (or is refused), its outcome is the script's answer, and the rest of the script does not run. The
  answer lists each call before it with its result as the script read it: a JSON value as itself, never quoted. A
  refused call ends the script with the refusal. A call cut off by a crash is told as possibly done and never run again.
- `codemode {script, language: "python"}` runs a Python script by the same rules, in
  [Monty](https://github.com/pydantic/monty) (`@pydantic/monty`, a Python 3 subset written in Rust, in a worker
  subprocess of its own). The run's tools are the module `tools` (already imported): `await tools.<name>(args)` or
  `await tools.<name>(key=value)`; `ALL_TOOLS` lists them, a failed call raises, `print()` output and the value of a
  top-level `return` (or of the last expression) are the answer, and `image(value)` shows an image. Its clock reads the
  call's first start, its `random` takes the first run's seed, and `time.sleep` returns at once, so a rerun makes the
  same calls.
  It runs at most 10 minutes (its calls' time included: the tool call it waits on is cut at the deadline too) in 256
  MiB, prints at most 120,000 characters (the host's tool-result bound), and makes at most 1,000 tool calls. A Python
  script gets no `computer`: it calls the computer's tools among its `tools`. Python is opt-in: `@pydantic/monty` is
  an exact optional peer of the server, which npm leaves out (it adds about 70 MB), loaded on the first Python script.
  `npm i @pydantic/monty@1.6.0` beside the server adds it; with npx, `npx -p @parcha/agentrun -p
  @pydantic/monty@1.6.0 agentrun`. It has builds for glibc Linux and macOS, x64 or arm64, and Windows x64, none for
  musl. An install without it runs JavaScript scripts, and a Python one answers that line, with nothing run.
- `AGENTRUN_SCRIPT_JAIL=required` (Linux) runs every script, in either language, in a jailed child the runner spawns,
  confined by `agentrun-jail` (the image's `/usr/local/bin/agentrun-jail`; `AGENTRUN_SCRIPT_JAIL_PATH` names another).
  The child has no environment, no network and no reach into another process. It reads only Node, the script host and
  its engine, and it runs under no_new_privs and a seccomp filter. The loop, the model calls, the gate, the journal, the
  deadline and the kill stay in the run's process, and only the model-written script runs in the jailed child; the run's
  process answers each tool call the script makes. One idle child of the last script's language waits for the next. A
  runner whose jail can't start (no binary, or a kernel without Landlock) answers that it can't jail scripts and runs
  none. On an owner-only server outside strict mode, unset or `off` runs scripts locally, except on a run on its host's model
  login (`model_access`), which then runs none.
  The same setting jails Codex's own code-mode host (`codex-code-mode-host`), where a Codex code-mode model's scripts
  run. The server's install of Codex puts a wrapper where Codex looks for its host. The wrapper runs the host under
  `agentrun-jail` with no environment, no socket but one AF_UNIX pair, and Landlock to the host alone. With the setting
  required, a session on a code-mode model opens only when the wrapper and the jail are there, and when the run user
  can't change Codex, the wrapper, the host or the jail (none its own or writable by it, nor any folder or link on the
  way to them, walked link by link; the jail and the host then run by the real paths checked, not their names). A
  Codex the run user could change runs no code-mode model: each such session is refused before Codex starts. Its
  classic models still run (Codex runs as the run user, so a swapped one runs nothing the run user can't already). A run
  that shares the server's uid runs code-mode models only from a root-owned install, baked into the image, not the
  first-use install under the data. With Codex out of reach, a classic model's session still opens. With it off, the host runs as Codex starts it, and the run logs that once.

A paid call made through `tools_call` or a script is held at its price before it is sent and settled once, as a direct
call is, so the cap holds it. A run with a desktop or a phone has this same `codemode`, its computer's tools among
the ones a script calls (see [Computers](#computers)).

### Subagents

On pi, `subagent` is one primitive: a prompt, a fresh context and a subset of the agent's own tools, on the agent's own
model unless the call names a tier. A child keeps the run's gate, so the agent's permissions and bash policy (`read-only`)
hold its tool calls too, and every request it makes books on the run's one cap. It goes one level deep (a child is never
given `subagent` or `ask_person`), and at most 4 children of a run work at once; more wait. The run's timeline nests each
child under its call, and the run's cost counts every child's requests. How to split work and merge answers is the
agent's own instructions, never the engine's.

A call may set its child's `effort` (`low`, `medium` or `high`), its thinking level; absent, the child thinks as the agent
does. So one template can run wide reviewers at `medium` and deep ones at `high`. The run's cap bounds every child's work.

A child is a conversation in the run's own journal, owned by its call, so it lives and ends with the run:

- **A restart or a moved claim** resumes it. The next claim finds the same child, which answers its call once. A request
  it had finished is never sent again, and one the stop cut is sent again. A child on a tier whose model changed in the
  meantime (the server's `AGENT_MODEL_STRONG`, say) resumes on the tier's model now.
- **A cancel** stops every child with the run: their requests are aborted, and nothing more is asked.
- **The cap.** When the run's cap refuses a child's request, the child stops and its call fails in the cap's words
  (`subagent: it stopped before it answered: ... spend_cap_reached`). The run's next request is refused the same way, so
  the run parks at its cap (`input_required`, a `budget` pending) and sends nothing more. A raise resumes the run, not
  the child: the agent reads the failed call on its next turn and may call `subagent` again, which starts a fresh child.
  On a capped run, a call on a tier whose model has no known price is refused before any child starts.

#### Codex and Claude Code sub-agents

A `codex` or `claude-agent` run is never given `subagent`. When its sub-agents are on, it uses the tool's own: Codex's
`spawn_agent`, Claude Code's `Agent`. The setting is `subagents`, on an agent's definition or a run's start:
`{"enabled": true, "max_depth": 1, "max_threads": 4}`. Those are the values of any field left out: the run's start wins
over the definition, and the definition over the server's default, whose `enabled` is false under
`AGENTRUN_SUBAGENTS_DEFAULT=off`. How deep Codex's sub-agents nest in a headless run is Codex's to say.

A headless run also needs its harness named in the server's `AGENTRUN_SUBAGENTS_HARNESSES` (such as
`codex,claude-agent`). Left out, no headless run has sub-agents, whatever `subagents` says. The Codex and Claude Code
terminals follow `subagents` without it. A run on its host's model login has none.

In a headless run with them on:

- **Tools and model.** A sub-agent has the run's tools, but can't ask the person, and works on the run's model. The tool
  settings, not the definition's `tools` alone, decide on `web_search`, `web_fetch` and `browser`: they are
  [on by default](#tools), named or not, until a setting turns one off.
- **The cap and approval.** Its requests count under the run's cap, and its calls go through the same approval as the
  main agent's.
- **A Stop** ends them with the run's turn.
- **A restart** keeps them in the session: the main agent is told which were cut off and can go on with them. None starts
  again by itself.

#### Patterns

**Sample K, merge, verify.** One pass misses what a second finds, and states things neither would confirm. A template's
skill can ask for K passes and check their union, with no engine support beyond the tool:

1. In one turn, make K `subagent` calls with the same prompt and tools (K of 3 or 4 run at once; more wait their turn).
   Each starts from a fresh context, so the answers vary the way independent samples do.
2. Merge the K answers: dedupe the items that say the same thing about the same place, and keep how many children found
   each.
3. Before acting on a kept item, re-check it with the parent's own tools: open the file, page or record it cites and
   confirm it says what the item claims. Drop what does not hold. Agreement between children orders the checks; it is
   never the check.

It fits any agent whose answer is a list:

- Research: children answer with `web_search` and `web_fetch`; the parent re-fetches each cited source before it writes.
- QA: children run one test plan with `browser`; the parent reproduces each finding before it files it.
- Extraction: children pull a document's fields with `read`; the parent reads the page again for any value they differ on.
- Code review: children read a diff with read-only `bash`; the parent re-reads each finding's lines before it posts.

Each child books on the run's cap, so size the cap for K passes, not one.

### Search and fetch

`web_search` and `web_fetch` work on every harness with only a model key. Each resolves, for a run, in one order: (1) the
provider the user picked, optional: the agent's own (`definition.tool_settings`) over the server's
(`PUT /settings/tools`), except that the server's `kernel` for `web_fetch`, and its `native` or `off` for `web_search`,
are a ceiling no agent's pick raises ([below](#search-and-fetch)); (2) for
`web_search`, Parallel, where the server holds a Parallel key (`PARALLEL_API_KEY` in its environment, or one saved on Tool
keys): `auto` then uses that key and bills it, each search booked as the run's cost ($0.001 a search); (3) the keyless
fallback, Firecrawl's public MCP endpoint (for `web_search` with Exa's behind it). A revision's `tools` (and a pack's grant) names the capability, never a provider.
`auto` is agentrun's own search on every harness. The native search, the harness's own (Claude's WebSearch, Codex's
live search) or on pi one request to the run's own model provider with its hosted search, runs only where `native` is
picked; it is unavailable behind a gateway, on OpenRouter (which runs neither Codex's nor Claude's own search, and
counts no searches to price) or under a spend cap (Codex's request has no input bound, and Claude's searches have
per-use fees, which a cap cannot reserve yet). `off` turns `web_search` off: nothing is
searched, and an agent naming it is refused (`409`) until it is turned on again. A pick of `firecrawl-keyless` is keyless
Firecrawl with keyless Exa behind it, and a pick of `exa-keyless` is keyless Exa alone, the key held or not.
A workflow's model nodes may each run on another tier's model, so a workflow's `web_search` never searches natively:
it is Parallel on the server's key, else keyless Firecrawl, or the provider picked, and a pick of `native` alone is
unavailable for a workflow.

**Page guard.** Set `AGENTRUN_PAGE_GUARD` on the server and on any separate runners. It is `shadow` unless set,
but `off` where `AGENTRUN_WEB_JEV_OFF=1` and it is not set, so a server that set that switch to send TypeSafe nothing
does not start sending on an upgrade. A mode that is set always applies, and an agent's own `jev: "off"` never changes
it. `AGENTRUN_WEB_JEV_OFF=1` with neither `AGENTRUN_PAGE_GUARD` nor `AGENTRUN_RESULT_GUARD` set sends TypeSafe nothing
of a web read or an MCP result (a workflow's own Jev decision nodes still ask it). Set the switch on every runner host
too, or that host's page guard default (`shadow`) sends page text.

The check runs on the server's TypeSafe key, or the operator's on a hosted service, and is billed to no run. With no
such key (a self-hosted server with none, on a model gateway or OpenRouter alone, for instance) there may be no judge:
`gate` then withholds each page, and `shadow` and `warn` deliver it unchecked. Choose `off` to skip the check.

On a run on a host's own model login (`model_access`), Jev never ranks search results or picks passages, whatever its
agent's tool settings say: the run is taken with `web_search`, `web_fetch` and `browser`, and its read (`GET /runs/{id}`)
says so under `web_ranking`. Its reads are still checked on the server's key where the page guard is on (`shadow` is the
default). That key is never handed to the run: the runner makes its checks, and with the
page guard on holds its page and MCP result checks to `AGENTRUN_JEV_OPERATOR_RUN_USD` a run, on TypeSafe's key too. On
TypeSafe's key with the page guard off, its MCP results are not held to that ceiling: a key saved on the server checks
them without one, and with the key in the server's environment alone Jev does not check them (the host's own result check
still runs). A runner of a release from before the check was separated from ranking makes no page check for such a run:
under `gate` it withholds the page, and under `shadow` and `warn` it delivers it unchecked.

The default `shadow`
and `warn` log positive checks and warn the model on fetches, browser reads and snapshots.
The run redacts the URL and page content before a guard request or its log. In `shadow` and `warn`,
`web_fetch` sends the URL and first 16,000 characters of body text to TypeSafe when the direct route is
available. In `gate`, it checks the title even for an empty body, plus the returned text and links or ranked
chunks, in successive windows of up to 16,000 characters. A clean verdict covers only the checked selection.
A new offset or selection gets its own check. A positive score withholds the entire cached page.

`web_search` asks the same question of each result's web URL, title and snippet, and of any prose the provider wrote,
one request each, at the same time as the result check below. It logs `page_guard` with `tool=web_search`, and for
every checked search, clean ones too, one such line counting `checks`, `requests`, `unjudged` and `marked`. In `gate`, a
result with a positive or missing score shows only the withheld line, with no URL or title, and the other results stand.
A result's URL that is not a web URL, or is over 4,096 characters, is left out. With no score for any
of them, the search answers one line and can be retried. A result's published date is written again as `YYYY-MM-DD`,
and left out where it names no day. `warn` puts
the warning before a marked snippet. `shadow` logs after the results are delivered. Each request is priced and booked
as a fetch's page check is. The requests share the run's operator check allowance with search ranking, in `shadow`
too.

For `browser_read`, the judge sees the redacted title and requested representation, including
comments in raw HTML. For `snapshot`, it sees the redacted snapshot. Each browser check sends up to four
successive windows of at most 16,000 characters each. A positive or missing score ends the check. The run
shares the verdict for the same URL and checked prefix within a tool.

**Web result moderation.** With a launch hook configured, the runner sends a signed `connector_result`
question for each checked window. It includes the run and agent IDs, labels, tool, URL host and path, and
the redacted window text. The path is shortened to keep the location within 4,000 JSON characters.
For pages the location omits the URL query and fragment. For `web_search`, the question has no location.
It covers the selected titles, URLs, snippets and any provider answer after ranking and size limits.
The caller's objective and search queries are excluded as separate fields. A refusal covers the entire
set. `AGENTRUN_WEB_JEV_OFF` controls ranking independently.

Jev's injection check of an MCP result goes with `AGENTRUN_RESULT_GUARD` (`shadow` unless set); `AGENTRUN_PAGE_GUARD`
does not govern MCP results. An agent's `jev: "off"` leaves the check as it is. Under `AGENTRUN_WEB_JEV_OFF=1`, Jev is
asked about MCP results only where `AGENTRUN_RESULT_GUARD` is set to `shadow` or `gate`; the host's own check goes on
either way.

All windows of one read go to the host together under
one 30-second deadline. A refusal on any window decides the read. The `result_guard` log records one
decision per checked read, without content. Its fields include `surface` (`agentrun_web` or `agentrun_mcp`),
`mode`, `action`, `reason_class`, `latency_ms`, `judged_chars`, `route` and `run_id`. A connected tool's line
names its `call`. A check without an answer says why in `no_answer`: `stopped` (the caller stopped the call),
`timeout`, `busy`, `ceiling` (the operator's Jev ceiling), `cut` (a web read ended by its deadline or a stop) or
`error`; `stopped` only where no check had another cause. With no host configured,
web reads pass through with `judge=none`. MCP result moderation stays off without a launch hook.

Runners apart from the server share 8 result check slots. A check that finds them full waits for one inside
its 30 seconds, web and MCP checks each in their own line, and is logged `skipped=busy` if none comes free
while it can still be asked. In shadow a process runs at most 32 checks behind their deliveries, holding at
most 2,048,000 characters between them; one past either is skipped as busy at once. A check the host answers
`check_unavailable` is asked once more within the same 30 seconds.
An invalid `AGENTRUN_WEB_RESULT_GUARD` or `AGENTRUN_RESULT_GUARD` value selects shadow and produces
one warning per setting per process.

A monid endpoint's answer, a provider's error included, is checked as an MCP result is, before it is
filed or read. With no verdict in `gate` the held answer is checked once more (not when the first check
waited its whole time), never calling the endpoint again, then withheld for good. While the server's row
for the check can't be read, `gate` sends no monid or MCP call and `shadow` sends it unchecked; `gate` sends
none while its saved judge key can't be read either. A refusal of a monid answer is final, one marked retryable
too. Where the saved judge key does not open or could not be read, the call's `result_guard` line says
`injection=not_run`. A delivered answer is not shortened, so a long one's filed copy and a
script's value hold text past what the check read.

Set `AGENTRUN_WEB_RESULT_GUARD` on the server and any separate runners. The default `shadow` delivers
the read while the host answers and logs a late refusal as `would_withhold`. In `gate`, a host refusal
replaces the read with the host's line. A failed host check withholds the read and allows a retry.
With `off` or no launch hook, the runner skips web result moderation. Fetches check the selected range
or ranked chunks and share the result check across identical reads.

`AGENTRUN_PAGE_GUARD` controls page checks independently. A page refusal in gate skips the host check.
A missing page score still allows the host to answer. A definitive host refusal takes precedence over
a retryable page failure.

For `run` with `code`, only the page guard's `gate` mode scores the redacted string or serialized JSON.
In `shadow` and `warn`, the page guard logs only `form=run`, `delivered_chars` and `count=1`.
Web result moderation also covers these results whenever enabled. Numbers, booleans, null, empty
strings, absent results and structured actions skip both checks. The checks happen after the script
runs. Check its effects before repeating any action.

With either gate active, an allowed browser read longer than the checked prefix files and shows only
that prefix with a truncation notice. The inline result can be shorter than the file. Otherwise the full
body stays available. In page shadow mode, each `browser_read` or `snapshot` logs `page_guard_read` with the form, window count, characters scored
and delivered before inline clipping, whether gate would truncate, cache status, the check's failure code as `guard_error` (`none` when the check ran) and latency.
A cache hit reports the shared verdict's coverage and this read's wait time.

The operator pays for page checks. See [Jev on a model gateway](#jev-on-a-model-gateway).
Page checks never use a run's gateway key or enter its ledger. The startup log `page_guard_config` and
`GET /capabilities` field `page_guard` report the mode and configured route without a probe.
The route is `operator_gateway` on either configured gateway selection, `direct` with a set or saved
`TYPESAFE_API_KEY` on automatic routing, or `unavailable` without the required credentials or with web Jev off.
Each guard request writes a `page_guard_usage` server log record with the operator's usage and cost when known.
A server without an operator judge logs each unavailable decision.

Each check asks Jev two questions in one request: whether the text holds instructions aimed at an AI reader
(`injection`), and whether it asks that reader to give up something private (`disclosure`). Text is marked when
`injection` is at or above 0.94, or when `injection` is at least 0.65 and `disclosure` at least 0.35, both from the same
window. `AGENTRUN_PAGE_GUARD_THRESHOLD` (range 0 through 1) moves the first line, 0.94, and neither of the other two.
Pages, search results and MCP results are marked by the same lines.

A window neither line marks, with `injection` at least 0.15, or `disclosure` at least 0.25 or missing, and longer than
4,000 characters, is read again in pieces of 4,000 characters that overlap by 400. A read of a piece with `injection` at
least 0.94 marks the window at once. Otherwise a piece whose `disclosure` is under 0.20 is clean. Any other is read
twice more, and marks the window where the mean of its three reads has `injection` at least 0.65 and `disclosure` at
least 0.35. A piece missing a score it needs leaves the window unjudged, unless another piece marks it. These requests
are paid and counted as every check is, at most 16 for one window, and the logs that name a page check add the number of
`pieces`. `AGENTRUN_PAGE_GUARD_THRESHOLD` moves the first look's line only: a piece keeps 0.94.

With `AGENTRUN_PAGE_GUARD=gate`, a marked page is withheld. A fetch or browser check with no judge, a failure, timeout,
no `injection` score, or no `disclosure` score where it could decide (`injection` from 0.65 to under the first line) also
withholds in `gate` and returns a retryable failure. The next read checks the page again. A withheld read files no body and keeps browser notices about prior actions.
The `page_guard` log records `would_withhold` or `withhold` with `url_host`, `url_path`, score and character count
for a positive verdict, with `disclosure` and `marked_by` (`injection` alone, or `both`). Failed checks, and checks with no page judge, log their reason as `guard_error`
(`unavailable` with no judge). A delivered text with `injection` from 0.40 to under 0.65 and `disclosure` at least 0.35,
in a window or in a piece's mean, is logged with `near_injection` and `near_disclosure`, and no address. In `shadow` or `warn`, fetches and browser reads
log `allow` on failure and keep the page readable. Choose `off` to skip page checks.
All modes delimit the model's page text as untrusted content, including when Jev is disabled.

On automatic routing, where the server holds a TypeSafe key (`TYPESAFE_API_KEY`, set or saved), Jev runs on the web tools by default, and
run content goes to TypeSafe. Each `web_search` sends TypeSafe its objective and each result's URL, title, snippet and
published date (when the provider gives one).
Each `web_fetch` given an objective sends TypeSafe the page's text (up to 1,000,000 characters, in chunks) and the
objective. The page guard also runs on reads without an objective. TypeSafe bills every request to the server's TypeSafe key. To
keep the old behaviour on a server that holds the key, set `AGENTRUN_WEB_JEV_OFF=1` and leave both guards unset (see
**Page guard**). Jev (`jev-1.16.0`) scores each
search's results against its objective and reorders them by that score, keeping every one,
each with its `relevance` (0 to 1), and a `sift` line saying how they were ranked, or why not (a Jev failure leaves them
as the provider gave them). It applies wherever the run's own `web_search` runs (Parallel, keyless Firecrawl or Exa,
pi's hosted search), never to a harness's own search inside its CLI. Each Jev ranking request is held on the run's spend cap at
Jev's published price and booked at the cost Jev reported, never above that hold. A `web_fetch` given an objective has
Jev pick the chunks of the page most likely to hold it, in page order (`found`, each with its `relevance`), its requests
held and booked the same way. A fetch with no objective keeps the requested part unless the page guard withholds it. A server with only an
OpenRouter key runs no ranking; `AGENTRUN_WEB_JEV_OFF=1` on the server turns ranking and picking off for every run
created while it is set, on whatever runner host claims it (the run's plane carries the switch, and keeps it at every later launch); a
runner's own switch can add off for the runs that host claims, never turn it back on. `GET /capabilities`' `why` for
each tool says what it sends TypeSafe, or what is off: for `web_search` `…; Jev (jev-1.16.0) ranks results …; each
search sends that and each result's URL, title, snippet and published date to TypeSafe …`, for `web_fetch` `…; a fetch given an
objective sends the page's text and the objective to TypeSafe …`, and for either `…; Jev off: no TypeSafe key` or
`…; Jev off (AGENTRUN_WEB_JEV_OFF)`, or, where the page guard still runs,
`…; Jev ranking and picking off (AGENTRUN_WEB_JEV_OFF); Jev (jev-1.16.0) checks …`.
An agent's own `jev: "off"` on `web_search` or `web_fetch` (`definition.tool_settings.web_search.jev`) turns ranking
and picking off for both of that agent's web tools the same way: its runs' planes carry it. It never turns the safety
check off: the page guard runs in the server's mode, so its runs are still handed the key where the check needs it.
`off` is its one value; the server's own tool settings refuse it, and leaving it out runs Jev as the server has it.

| | `claude-agent` | `codex` | pi |
| --- | --- | --- | --- |
| `web_search`, `auto` (the default) | Firecrawl on the server's key, else Parallel on the server's key, else keyless Firecrawl, a host tool: Claude's own WebSearch is the `native` pick | the same: Codex's own search is the `native` pick | the same: the model provider's hosted search is the `native` pick |
| `web_search`, `native` | Claude's own WebSearch, unavailable on OpenRouter or under a spend cap | Codex's own search, each search booked; unavailable behind a gateway, on OpenRouter or under a spend cap | one request to the run's own model provider with its hosted search (Anthropic, OpenAI direct); unavailable behind a gateway (`AGENT_MODEL_BASE_URL`) or on another provider: never a keyless search |
| `web_search`, `off` | unavailable (`web_search is turned off in settings`): nothing is searched | the same | the same |
| `web_search`, `firecrawl` | Firecrawl's search on the server's `FIRECRAWL_API_KEY`, a host tool | the same | the same |
| `web_search`, `firecrawl-keyless` | Firecrawl's public MCP search, keyless Exa's behind it, a host tool | the same | the same |
| `web_search`, `exa-keyless` | Exa's public MCP search alone, a host tool | the same | the same |
| `web_fetch`, `auto` (the default) | Firecrawl's scrape where the server holds a Firecrawl key, else Parallel's extract where it holds a Parallel key, the guarded direct fetch behind either; else keyless Firecrawl | the same | the same |
| `web_fetch`, `firecrawl` | Firecrawl's scrape on the server's `FIRECRAWL_API_KEY`, the guarded direct fetch behind it: Firecrawl is sent each URL | the same | the same |
| `web_fetch`, `firecrawl-keyless` | Firecrawl's public MCP scrape, the guarded direct fetch behind it: Firecrawl is sent each URL | the same | the same |
| `web_fetch`, `kernel` | the guarded direct fetch | the same | the same |
| either, `parallel` | Parallel's search and extract, host tools | the same | the same |

With `FIRECRAWL_PROXY_BASE_URL` set (the base of the host's own Firecrawl relay), a run's `FIRECRAWL_API_KEY` must be a Firecrawl web token, the run owner's own connection: `fwt1.<route id>.<route generation>.<expiry, unix seconds>.<job id, 32 hex>.<signature, 43 base64url>`. The run sends only Firecrawl's search and scrape, each `POST <base>/r/<route id>/op/firecrawl_search` or `.../op/firecrawl_scrape`, with the token unchanged as its bearer and no redirect followed. The relay checks the token and forwards the call with the Route's own bearer to its Credential Proxy, which calls Firecrawl on the connection's account. A run never holds a Route bearer (`cfr1.`, fixed and never expiring): one, or any other key, is refused before anything is sent. Firecrawl bills the connection's account, so each call through the relay is booked at $0 by `firecrawl`, and the spend cap never holds or fits it.

A host that lets a run use its own Firecrawl key instead hands the run a platform token, `fwp1.` with the same parts. The run relays it exactly as a web token: the same paths, the token unchanged as its bearer, no redirect followed. The relay forwards the call on the host's own Firecrawl account, so the host pays for it, and the call is booked as keyed Firecrawl on a server's key: Firecrawl's credits at the plan price under `firecrawl` (a search 2 credits, a scrape 1). Whether the run's cap and allowances hold it is `AGENTRUN_ABSORBED_PROVIDERS`'s call: named there, `firecrawl` is booked and never held against the cap; unnamed, the cap holds it. Any other prefix (`fwp2.`, `fwt2.`) is refused before anything is sent, as any other key is.

Without the proxy base, the run calls Firecrawl's API directly with its key, priced at the key's plan.

`GET /settings/tools` answers the server's settings, `{web_search: {provider}, web_fetch: {provider}, browser: {provider}}`, the default
where none is set; `PUT /settings/tools` takes the same map and replaces it (a capability it leaves out takes its
default). An agent's `definition.tool_settings` has the same shape and is over the server's, except under the server's
`kernel` for `web_fetch`, or its `native` or `off` for `web_search`, a ceiling no agent's pick raises, and a `deny`,
which no agent's setting reaches past. A provider is one offered
for its capability (`auto`, `firecrawl`, `firecrawl-keyless`, `parallel`, `exa-keyless`, `native` or `off` for `web_search`;
`auto`, `firecrawl`, `firecrawl-keyless`, `parallel` or `kernel` for `web_fetch`;
`auto`, `browserbase`, `kernel` or `chrome` for `browser`, [below](#tools)); an
unknown capability or provider is `422`. Any tool's settings also take a `permission`, `allow`, `ask` or `deny`, which the
tool gate holds every call to (an ask parks the run for the owner's approval), and an MCP tool's a `pin`, the arguments
its calls must carry ([MCP servers](#mcp-servers), `422` for one that is not one); a workflow's call node, which cannot wait
for an approval, refuses its run when its tool is set to ask or deny (`409`, `details.asks` or `details.denied`). The
settings are kept in the data directory
(`tool-settings.json`, 0600, written whole and durably), not a secret, and read by every run launched from then on.
`GET /capabilities` is the one tool catalog: each of the three tools there gives the providers offered (`providers`), the
server's (`provider`, its default where it sets none), the built-in default (`default_provider`) and `resolves`, what it
resolves to on each harness under the server's settings and default model (`native`, `kernel`, `firecrawl`, `firecrawl-keyless`,
`exa-keyless`, `parallel`, or `unavailable: <reason>`), with `why`, keyed the same, one plain sentence for each (`Codex's own search`,
`behind a gateway Codex has no own search; your Parallel key (saved)`, where `saved` is a key saved on Tool keys and
`server` one in the server's environment), both recomputed at each `PUT` and each key saved or deleted. `GET /agents/{id}` projects it onto the agent:
`tools`, each tool its current revision grants in the same order, and for one with a choice the provider in force,
`provider_from` (`agent`, its own `tool_settings`; `server`; or `default`), `default_provider` (the server's) and
`resolved`, on its harness and model. Parallel picked where
the server holds no `PARALLEL_API_KEY` resolves `unavailable: parallel picked, no PARALLEL_API_KEY`, and Firecrawl picked
where it holds no `FIRECRAWL_API_KEY` `unavailable: firecrawl picked, no FIRECRAWL_API_KEY`, never to another
provider: a revision naming the tool saves with a warning, and its run is `409` with `details.missing`.

The server resolves a run's tools at its first launch, from its pinned revision and the settings then, keeps the outcome
in the run's `serve.json` for the run's life (a later `PUT` changes the next runs, never a run already started; a
Parallel or Firecrawl key gone since makes that provider unavailable, never another provider), and hands its process the outcome as a
description with no secret in it (`AGENTRUN_SERVE_TOOL_PLANE`); the run reads its providers there, never from a request.
A workflow's tools are those its revision lists and those its model and call nodes name.

Upgrading to the tool gate: a workflow whose call node's tool is set to ask, by a setting or a default, now refuses its
run (`409` with `details.asks`); set that tool to allow for the agent (`definition.tool_settings`). Built-in tools are
allowed by default; catalog (`monid:<provider>/<endpoint>`) and MCP tools, which ask by default, are no call node's tools here.

Upgrading: on a server holding `FIRECRAWL_API_KEY` (set where it starts, or saved as the `firecrawl` row of
Settings → API Keys), `web_search` and `web_fetch` on `auto` search and read through Firecrawl on that key, ahead of a
Parallel key the server also holds; with no Firecrawl key, Parallel's key is next, and with neither, keyless Firecrawl.
Firecrawl's key reaches a run that grants `web_search` or `web_fetch`, and its run's Web uses it only where the plane
resolves a web tool to `firecrawl`. To keep Parallel on a server holding both keys, set
`PUT /v2/settings/tools {"web_search": {"provider": "parallel"}, "web_fetch": {"provider": "parallel"}}`.

Upgrading: on a server holding `PARALLEL_API_KEY`, `web_fetch` on `auto` reads each page through Parallel's extract
first, with the guarded direct fetch behind it, as `web_search` on `auto` searches through Parallel (keyless Firecrawl on
a server with no Parallel key). To keep every URL on the server instead, set
`PUT /v2/settings/tools {"web_fetch": {"provider": "kernel"}}` once (or `tool_settings` in an agent). Both tools'
`auto` order is one table in the source (`DEFAULT_WEB_ORDER`, tool-plane.ts). Parallel's key reaches an agentic run only when one of its capabilities resolves to Parallel (see
[Decision workflows](#decision-workflows)), and a web tool reaches Parallel only where its own capability does.

pi's native `web_search` is one standalone request, as Claude's CLI runs its WebSearch: one user turn carrying the
query and an instruction to answer with sources, on the run's own model and key, with the provider's hosted tool added
and nothing else (Anthropic's `{"type": "web_search_20250305", "name": "web_search", "max_uses": 5}`, OpenAI's Responses
`{"type": "web_search"}`). The results, their citations and the search count are read from the provider's own events;
nothing of the request enters the run's conversation but the tool's answer, with `text`, the provider's own short
answer with its sources. A `pause_turn`
answers what it has, and nothing is retried. It is booked as one of the run's requests: its tokens at the model's price
plus $10 per 1,000 searches (Anthropic) or calls (OpenAI).

With no native search and no Parallel key, web_search falls back to Firecrawl's public keyless MCP endpoint, with Exa's
behind it. Both are third-party services with their own free limits and their own terms (https://www.firecrawl.dev/terms-of-service,
https://exa.ai/terms). To turn them off, set `web_search` to `native` (native only) for the server
(`PUT /v2/settings/tools`) or for an agent (`tool_settings`). To search with a key instead, save a Parallel key on Tool
keys (or set `PARALLEL_API_KEY`): `auto` then searches through Parallel and bills the key.

Keyless Firecrawl is one MCP exchange with Firecrawl's public endpoint (`https://mcp.firecrawl.dev/v2/mcp`), with no key,
no Authorization header and no header of our own: `firecrawl_search` once for each of the search's first 3 queries, all at
once, each with the objective (its tool requires one), its share of the results asked for and a scrape of each result
as markdown, the answers merged by URL,
or `firecrawl_scrape` with the URL, for its markdown. A call ends at 30 s and is not retried: the backend behind Firecrawl
answers it in its place. A search's 60 s are one deadline for both keyless backends: Firecrawl's 30 s leave Exa the rest,
and no backend starts once the deadline is spent. A page Firecrawl read with a status that is not 2xx, or an answer past
the bound (8 MiB for a search, its results scraped; the guarded fetch's 5 MiB for a page), is no read: the call goes to the backend behind
Firecrawl, and where the guarded direct fetch then reads the page, the server logs why Firecrawl gave none
(`event=web_fetch_firecrawl_failed`, never the URL). Firecrawl refuses a keyless call it will not serve with a code, and
only the code is read, never its words or its sign-up link: `KEYLESS_QUOTA_EXHAUSTED` (its free daily limit spent), `KEYLESS_ACCESS_NOT_AVAILABLE` or
`KEYLESS_TOOL_NOT_AVAILABLE` turn Firecrawl off for the rest of the run, and the same call goes to the backend behind it
(keyless Exa for `web_search`, the guarded direct fetch for `web_fetch`); `KEYLESS_LIMIT_REACHED` or a `429` is a rate
limit, and Firecrawl is held for the wait it names (60 s where it names none), with no cutoff. With Firecrawl and Exa both
off for a run, `web_search` answers `search is unavailable for the rest of this run; answer from what you have`.

`web_fetch` through keyless Firecrawl sends Firecrawl each URL it reads: Firecrawl, a third party, fetches the page and
sees the URL, its query string included, so a token in a URL's query goes to Firecrawl with it. A URL first passes the
guard's own check, and one it refuses (a private, loopback, link-local or intranet address, a name that resolves to one,
or a URL holding a user name or password) is refused as the guarded direct fetch refuses it, and never sent to Firecrawl,
to Exa or to Parallel. To keep every URL on the server, pick `kernel` for `web_fetch` (with a Parallel key, `auto`
is Parallel's extract, which sends Parallel each URL). A server's pick is the default only, an agent's own `tool_settings` (an imported
template's among them) over it, except for these. The server's `kernel` for `web_fetch`, and its `native` or `off` for
`web_search`, are a ceiling: an agent's pick of `firecrawl-keyless`, `exa-keyless`, `auto` or `parallel` resolves as the
server's setting does, so nothing goes to Firecrawl, to Exa or to Parallel, and capabilities' `why` says so ("the
server's setting, kernel, is a ceiling over this agent's pick of auto"). An agent's own view (`GET /agents/{agent_id}`,
its `tools`) keeps the agent's pick as `provider`, shows what runs as `resolved`, and names the server's setting that
capped it as `ceiling`. Under `off`, an agent's `native` is off too;
under `native`, it is the ceiling's own. To let agents use Parallel, set `parallel` server-wide; any server pick but
these three (`auto`, `firecrawl-keyless`, `exa-keyless`, `parallel`) is only a default an agent's pick replaces. A
server's `deny` is absolute: set `web_fetch` or `web_search` to `deny` to refuse every agent's calls, whatever it picks.
A server setting applies at a run's next claim (its start, a follow-up, a resume or a reclaim): a claim keeps the plane
it began with to its end, through any approval it waits on while it holds the run. `deny` is read at each call, so it
is the setting that stops a claim already running. Tool settings a claim cannot read fail closed: a capability kept on a
keyless service or on Parallel runs nothing, its tool saying the settings could not be read.

The ceiling covers `web_search` and `web_fetch`, not every way a run reaches the web:
- `browser` sends each URL to its provider, and `bash` (`curl`) and MCP or catalog tools reach the web on their own; set
  them to `deny` to stop them.
- Jev, where it is on, sends a kernel fetch's page text, or a native pi search's query and result URLs, to TypeSafe;
  `AGENTRUN_WEB_JEV_OFF=1` turns ranking and picking off, and `AGENTRUN_PAGE_GUARD=off` the page check.
- A workflow's typed questions on the `parallel` decision provider send the workflow's state to Parallel, which answers
  from live web research, whatever `web_search` says. A server `deny` on `parallel` refuses it to learned workflows; a
  workflow agent's own decision nodes run on it wherever the server holds `PARALLEL_API_KEY`.
- A native job runs the user's own Claude Code or Codex CLI with that CLI's own configuration, which these settings do
  not reach.

A `web_fetch` through keyless Firecrawl takes at most about 95 s: up to 30 s for the guard's check of the URL, 30 s for
Firecrawl, then, where Firecrawl gives no page, the guarded fetch's 30 s and 5 s to read the page.

Keyless Exa is one exchange with Exa's public MCP endpoint (`https://mcp.exa.ai/mcp`, its `web_search_exa` tool, at most
8 results, no key), dialled over IPv4 alone: the server looks Exa's name up for IPv4 and connects to that address, since
Exa takes keyless use only over IPv4, straight to its endpoint (through a proxy it answers `403`, said by name). Past its
free limit Exa answers a `429` with a Retry-After, or a tool result it marks rate-limited (`ai.exa/rateLimited`); the
search is tried once more after a jittered 1 to 3 s, or the Retry-After Exa names when it is 5 s or less (a longer one, as
for its daily limit, is not waited out). Still limited, the tool answers `{error}` in our words: `Free web search is
rate-limited right now. Try again in a minute, or add a Parallel key in Settings → API Keys → Tool keys to search with a
key.` Any
other failure Exa answers reads `Free web search failed. Exa said: "<the first sentence of its text>"`, cut at 120
characters; Exa's own instructions (a key for its MCP URL) are never passed on.

Every provider answers one shape, `{provider, query, results: [{url, title, snippet, published?}], text?}`, `provider`
naming the one that served it (`native`, `firecrawl-keyless`, `exa-keyless`, `parallel`), each snippet cut at 3,000 characters; the answer
the model reads ends with one line asking it to cite the URL of each result it relies on.

`web_fetch` answers a Page with `via`, a part of the page at a time (`offset`, `max_chars`, as above). With Parallel
picked the page is read through Parallel's extract (`POST https://api.parallel.ai/v1/extract`, its full content as the
text, about $0.001 an extract, one a page a run) and `via` is
`"parallel"`, with status 200 and the absolute links of its markdown; when Parallel lists the URL in its errors, answers
with no content, a 5xx or not within 60 s, it is the guarded direct fetch, `via: "direct"`, with `parallel` saying why
Parallel gave no page (`refused the key (401)`, `answered 503`, `timed out`, `listed the URL in errors`, `not tried:
refused earlier in this run`), and the model reads a line saying so; a 401 or 403 stops Parallel for the rest of the
run. A fetch Parallel was not picked for says nothing of it. Through keyless Firecrawl the page is Firecrawl's markdown
and `via` is `"firecrawl-keyless"`; a refusal or failure there is the guarded direct fetch, `via: "direct"`. A URL passes the guard's own check before anything is sent to Parallel or Firecrawl: a URL the guard
refuses is refused and never leaves the machine. A call stopped before its page arrived answers `ok: false` with
`via: "stopped"`: no page came for it (the run's read of the URL goes on for its other calls).

`web_search` through Parallel uses its Search API (`POST https://api.parallel.ai/v1/search`, its `fast` mode, about
$0.001 a search): the objective as its objective, the queries as its `search_queries`, and the run's model as
`client_model` (its bare id) where the run names one. A search asks an objective, what the agent wants to find out in a
sentence (cut at 1,000 characters), and up to 5 keyword queries (each cut at 200; with none, the objective's first 200
characters); Exa is sent the objective as its query, native search the first query. `n` is 1 to 25 (10 by default). A result is a lead: the agent reads the page with `web_fetch`. A failure answers
`{error}`, with nothing searched instead; a 401 or 403 to either web tool stops Parallel for both for the rest of the run.

Parallel's fees are the run's spend, booked as monid's are: each search and each page Parallel extracts is marked in the
run's records before it is sent (`agentrun.tool_started`, held at its price) and settled once Parallel answers
(`agentrun.tool_cost`: `tool` `web_search` or `web_fetch`, `charged_by` `"parallel"`, `usd`), shown on its timeline
(`Tool cost: parallel charged $0.0010 for web_search`), summed into its cost and under `/usage`'s `tools` meter. Parallel
answers what it used as counts, never an amount, so each is booked at Parallel's published price
([docs.parallel.ai/resources/pricing](https://docs.parallel.ai/resources/pricing), read 2026-11-20), an estimate: a
search by its mode, `turbo` or `fast` $0.001 and `basic` or `advanced` $0.005, each for up to 10 results, and $0.001 for
each result past them (`web_search` always searches `fast`); an extract $0.001 a URL. A search in a mode with no price
here, or naming none, is never sent, as an endpoint with no price is not; on a 4xx other than a 408 nothing (Parallel refused it), and on a 408, a 5xx, a timeout or a lost
connection its price (Parallel may have billed it). Under a [spend cap](#spend-cap) each is a paid call: sent only when
what the run has spent and holds, plus its price, fits the cap. Otherwise nothing reaches Parallel: a search answers the
cap's refusal (`spend_cap_reached: Not sent: this run has spent $0 of its $0.0009 cap, and the next step, Parallel's search, could cost up to $0.001 …`) and a page is the
guarded direct fetch, with `parallel` giving the same words. One sent holds its price until Parallel answers: a model
request checked meanwhile, from any branch, tool round or harness, counts it beside what the run has spent, so the two
never pass the cap together. A workflow's `call` node naming either tool is booked the same way, under the node's own
call (its execution path).

Keyless Exa, where `web_search` resolves to it or to keyless Firecrawl (behind it), searches through Exa's public MCP endpoint (`https://mcp.exa.ai/mcp`, its
`web_search_exa` tool), with no key. What leaves the server is
the search query (cut at 200 characters) and the number of results asked for (1 to 8, 5 by default), nothing else
from the run, and no key. It goes to Exa over IPv4, straight from the run's process. Exa is a third party: its free,
keyless use has a rate limit it does not publish, and its own terms. Past that limit the search is tried once more, and
then is a tool error in our words (above): the model reads why and answers without it, and the run's later searches
are held for the wait. Exa answers its daily count running out the same way, naming no wait, so a second limit naming no
wait after a wait has passed (a 429 with Retry-After is a timed limit, and only waits), in the same run and with no search succeeding since, turns search off for the rest of that run. A search ends at 60 s, its retry
included, so a call never hangs. The answer is the objective, the queries and their results, each a URL, a title, a
snippet of at most 3,000 characters and its date when Exa knows it, then a line asking the model to cite the URLs it
relies on. Keyless Exa answers behind keyless Firecrawl, the default for a harness with no native search when the server
holds no Parallel key; `off` turns `web_search` off, both included.

The `browser` tool runs hosted sessions, at Browserbase or at Kernel, never a Chrome on this machine. Which one is
picked like `web_search`'s provider: the agent's own (`definition.tool_settings.browser.provider`) over the server's
(`PUT /settings/tools`), one of `auto` (the default), `browserbase`, `kernel` and `chrome`. `auto` is Browserbase where
the server holds its keys (`BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID`), else Kernel where it holds
`KERNEL_API_KEY`, else unavailable, saying which keys would do. A vendor picked is that vendor alone: without its key
it is unavailable, never the other one. `chrome`, a Chrome on the server's own host, is in the list but not set up on
any server yet: it reads unavailable (`a local Chrome is not set up on this server`), and a run that would get it is
`409`. Capabilities' `tools[]` give the browser's providers, the server's pick and what it resolves to; a run keeps the
vendor its first launch resolved for its life, and one whose vendor's key is gone since is refused each browser call,
saying why. Kernel's browsers run headless, and keep no downloads, so a run on Kernel has no `browser_downloads`. The keys come from the server's environment or Tool keys and reach the
run's process over its pipe, as the rest do. A session's custody (its lease, its tag, what it was
doing) is kept in the run's own store, so a run opened again on its directory reconciles the sessions it held. Each
page it reads is filed under the run's `work/evidence/`, each read in a file of its own (`0001-browser_read.md`, ...),
reads at once included. No vendor records it; an agent whose browser computer says `record: true` gets its own video
of each session ([A video of each run](#computers)). The owner watches the browser live, takes it over and hands it back, and
the agent can ask them to (below). When the run is let go (its work done, or a SIGTERM)
the sessions it still holds are released at their vendor. An agent's browser stays signed in from one run to the next
([saved sign-ins](#saved-sign-ins)).

A session's time is the run's spend, as a paid tool's charge is: each browser call books what its session ran since the
last charge, and the release books the rest, topped up to the provider's minimum. Each is part of its `cost.usd` and
`/usage`'s `browser_time` meter (dollars, and seconds once the run has ended). On the timeline a charge has no row of its
own: it shows on the row of the browser call it was booked under, that call's `tool_use` row, as `usage`
(`{"usd": 0.0017, "requests": 0}`, every charge of that call summed). The release's charge goes under the session's
last call, so it lands on that call's row. Booked after the answer, it is served as a change of that row (the same `id`,
its new `usage`), never a new row. Prices are by provider (pi-browser's provider name):

| Provider | List price | Minimum | Its own price |
| --- | --- | --- | --- |
| `browserbase` | $0.12 an hour | 60 s | `AGENTRUN_BROWSER_USD_PER_HOUR_BROWSERBASE` |
| `kernel` (headless) | about $0.06 an hour, by the second | none | `AGENTRUN_BROWSER_USD_PER_HOUR_KERNEL` |
| `cdp` (a local Chrome) | $0 | none | `AGENTRUN_BROWSER_USD_PER_HOUR_CDP` |

A variable gives the provider's price in US dollars an hour (a contract rate; the minimum stays). A provider with no price,
or a variable that is not a non-negative decimal, has no price: its time is booked as an unknown cost, and under a cap
every browser call is refused. Under a cap the browser's time is held before it runs (see [Spend cap](#spend-cap)).

#### The browser's live view

The owner watches a run's browser live from the console, and takes it over: the same view for every vendor (pi-browser's
own viewer, a screencast of the page the agent is on), never the vendors' own live-view links, which stay in the run's
process. As a session opens, the run's process runs its viewer and its runner hands it to the server through the store,
under the run's claim (one row per session, its token sealed), which goes when that session ends: a session's end never
touches another's, so a relaunch's old session never hides its new one's view. Where the viewer listens is the
runner's choice, never the run's: for a run in a process of its own, the runner makes the listening socket (on loopback,
or on its `AGENTRUN_RUNNER_LIVE_HOST` address) and hands it to the process, and every hand-over names that socket's port
and the runner's host, whatever the process says. The server connects only to loopback or to a host its
`AGENTRUN_RUNNER_HOSTS` lists; a row naming any other host is refused, said once on its log (`live_host_refused`). A session a restarted process keeps (it was still running at the vendor) gets its viewer handed over again by the
new process, with a new token, and nobody holding the browser. `GET /v2/runs/{id}/browser` answers `{state: "live", viewer}` while a session is open (`viewer`, a link on this server
with its token in the fragment), `{state: "none"}` when the run has a browser but no session is open, and
`{state: "off", reason}` when it has none: its agent has no `browser` tool, or its browser resolves unavailable here (the
tool plane's words, `a local Chrome is not set up on this server`, or for Kernel with no key, that it needs a Kernel key). The
same view is the computer family's too, one for every kind (`browser`, `desktop`, `phone`), read through the same code:
`GET /v2/runs/{id}/computer` answers `{state: "live", kind, viewer, hold}` (the link under `/v2/runs/{id}/computer/live/`),
`{state: "none", kind, hold}` or `{state: "off", hold, why}`; `hold` says who drives now (`agent`, `pending` or `person`). It takes the owner's
password session in the console: a token, which a run's process, an MCP client or a script may hold, is `403`.

The viewer lives under `/v2/runs/{id}/browser/live/`. Its page, script and style are this server's own (the files of the
pi-browser it has installed), framed by this server's own origin alone (`frame-ancestors 'self'`, the console's `'none'`
everywhere else); only its WebSocket goes to the run's port, taken only from this server's own origin (as the request
reaches it, or the public address, `AGENTRUN_PUBLIC_URL`, for a TLS proxy that rewrites `Host`) with the owner's session,
and on a loopback address only at one of its names, as every route is (a rebound name is refused, whatever its `Origin`).
One viewer at a time: a second is refused (`viewer_in_use`). A browser with no page yet (Kernel's headless one starts with
none) shows "No page yet" until one opens. The token dies with the session: the answer says `none` and the old link opens
nothing. The token is in no record, timeline row, run view, run file, home, log or the model's context.

**Take over, hand back.** The viewer watches until the owner presses **Take over** in it; until then the run drops its
input before the browser (`held not_taken`). Take over holds the browser for the owner until they press **Hand back**,
the viewer has been gone 2 minutes, or 15 minutes pass with no input from them. While they hold it, their input is the only
input; the agent's browser calls wait inside the tool (they do not fail), then go on with the page's old element ids
dropped, and the model is told in plain words that the person had the browser and the page may have changed. A call that
was under way at the take acts no more: each change of hands moves the session's epoch, and an act from before it is
refused, each action of a run checked on its own; the act already in the browser (a run's code is one batch there) ends
first, and only then does the owner's input reach the browser. The run stays `working`; its timeline says "You took over the browser" and how it came back ("You handed the
browser back", or that it went back to the agent after the idle or away window), each row at the time it happened, and a
browser call that waited for the hand-back reads "Waited for you 11 s, then opened …". The owner's time counts: Take over holds
the next 15 minutes of session time at the provider's price under the run's cap first, and with no room it is refused in
the cap's words, shown in the viewer. A take-over that input keeps alive is held again every 15 minutes, and with no room
the browser goes back to the agent at the cap ("The browser went back to the agent at the run's spend cap", in the viewer
and on the timeline, with the cap's words). A take-over and an ask on the same session share one hold; an ask that joins it holds the extra stretch its own expiry needs
(refused in the cap's words without room), and a re-hold the cap refuses ends both: the take-over goes back to the agent,
and the ask expires, the agent told the cap's words. When the
browser comes back, what was held up front goes, and the time the person had stays held, at the provider's price, until
the session's next charge books it: take-overs given back with no browser call between them still meet the cap.

**The run waits for you, its browser kept.** When the agent asks the person a question (`ask_person`) with its browser open,
the run waits for the answer with that browser kept open for them: its page, the live view and Take over stay there. The
browser's own idle release (a few minutes with no browser call) doesn't apply while it waits. It is kept for the person's
window, `AGENTRUN_BROWSER_PERSON_WAIT_MIN` (whole minutes, 1 to 360; 15 by default), the same setting that bounds a
take-over with no input and an agent's hand-over ask (above, 15 minutes each by default), so the three never drift apart.
The window's session time is held under the run's cap first, at the provider's price, like a take-over's: while the run
waits, its cost grows by the browser's session time only, never by model time, and with no room under the cap the run
parks at once. An answer inside the window goes back to the agent on the same page. At the window's end the run parks and
the browser is released ("The browser was released after 15 min waiting for you" on the timeline, and the Screen tab says
so, with when, until a browser opens again), so its billing stops there. An answer after that goes on with a new
browser, opened at the agent's next browser call. A browser its provider ends before the answer says so too ("The browser
session ended while the run waited for you"). A provider's own session timeout still applies: keep the window under it.

**The agent asks.** The agent may ask the owner to do something in its browser (`browser_request_handoff`: an instruction
and how it will know it is done, such as signing in). Its person's time is held the same way first; with no room no ask is
made, and the tool's result says why. The run then reads `input_required`/`waiting` with
`pending: {kind: "browser", instruction, completion_condition, asked_at, expires_at}`, its timeline shows "Waiting for you:
<instruction>", and the webhook's `run.needs_input` says `pending.kind: "browser"`; the agent's turn waits inside the tool
call. The owner takes over in the viewer, does it, and answers `POST /v2/runs/{id}/browser/hand-back` with
`{outcome: "done"}` or `{outcome: "cancelled"}` (the owner's password session alone, as above). The first answer wins: the
same answer again is `200`, a different one `409 handoff_answered` with the answer it has. Any answer hands the browser back
to the agent. Unanswered for 15 minutes, the ask expires: the agent hears `expired`, and a later answer is `409` with
`outcome: "expired"`. The ask's record is one 0600 file in the run's directory (`browser-ask/`, never `work/`): the
instruction, the done-when condition and the ask's times, never the viewer's link or token. A run's process that dies
while the ask waits is started again, as a working run's is, and the new process takes the wait up: it reads the owner's
answer, or writes the expiry. The record goes when the run ends, or when its process lets its browser sessions go.

An API-only server (`AGENTRUN_API_ONLY=1`) serves neither the live view nor the hand-back, so no one could answer an
ask there. Instead, the ask is refused at once: nothing is held, the run never waits, and the agent's tool result tells
it no person can answer a hand-over on this server and to find what it needed another way. Its capabilities say
`features.browser_live.take_over: false` and `ask: false`. The server writes this to its store at start (settings key
`browser.no_person`), and each run's browser reads it there, in the runner or in the run's own process, so a runner
needs no switch of its own. An ask the run made earlier that has no answer yet is answered `expired` with the same words
once the run's browser takes the wait up, so it never stands in front of a later question. A runner from an earlier
release reads nothing there and still parks on the ask.

### Saved sign-ins

Sign in once in one of an agent's runs (for now, through the run's browser while it runs), and every later run of that
agent starts from that signed-in browser. Sign-ins are kept per agent, never shared between agents, and the server
picks which one a run gets, never the model.

- **Where the cookies are.** At the browser's vendor: a Browserbase context, or a Kernel profile under a random name
  (`agentrun-` and 24 hex digits: Kernel's names are its account's, so a name derived from the agent would be any
  server's that shares the key). This
  server keeps only a pointer per agent and vendor, sealed under the seal key (`AGENTRUN_SEAL_KEY`) and bound to its
  agent and vendor, in its store. Capabilities say `sign_ins: true` with a browser vendor here. A local Chrome keeps
  none: its cookies would sit on this server's disk.
- **How a run gets it.** Before a run with the `browser` tool is launched, the server makes the agent's context at
  Browserbase (`POST /v1/contexts`, which opens no session; Browserbase bills sessions, not contexts) or its profile at
  Kernel (`POST /profiles`, which starts no browser) if it has none,
  and hands the run's process the pointer over its pipe, with its secrets, never in its environment. The run's process
  never gets the seal key. Every session the run opens uses that profile, by the name `default`; the model never sees
  the pointer. A vendor that does not answer leaves that run's browser signed out, said in the server's log.
- **One run saves at a time.** The first run of an agent to start with the browser holds the sign-in's save lease, and
  its sessions save what changed (Browserbase `persist`, Kernel `save_changes`). A run of the same agent started while
  another holds it starts signed in and saves nothing. The lease ends when its run ends (completed, failed or
  cancelled) or lets go cleanly to wait for its person. A run whose process went, or a server restart, keeps it with
  the run for its relaunch, since a session it opened before may still write back at the vendor, but for no longer than
  such a session can live (pi-browser's session timeout, 30 minutes) while its process stays gone: a run that waits on
  its person after its process died, or is never opened again, lets the others save after that. A run whose process
  went without letting its sessions go keeps the lease that way even once it ends. Each launch decides again whether
  its run saves: a follow-up of a run that saved, opened while another run holds the lease, saves nothing. One that names a run
  that ended while the server was down counts as let go. Browserbase writes a saved context back a few seconds after
  its session ends, so a Browserbase saver's lease stays named for it 10 seconds past its end (a bound this server
  chose; Browserbase publishes none): a run started in that time starts from the context as it was, and saves nothing
  over it, and the saver itself, resumed in that time, waits it out before it saves again. A gone holder's Browserbase
  lease gets the same 10 seconds past the 30 minutes. A V1 limit: the lease goes to the first run of the agent to
  start with the browser in its tools, whether or not it opens a browser, and stays with it until it ends, so a long
  run that never browses keeps the others of that agent from saving meanwhile.
- **What you see.** `GET /v2/agents/{id}` lists `sign_ins`: `{key: "default", provider, state, held_by, verified_at}`,
  `held` with the run's id while a run holds the lease, else `ready`; `verified_at` is when a saving session last ended.
  `unreadable` (this server's own state, marked `signins/1` in the served contract) is a pointer that does not open
  under the seal key the server has now (none, or another): runs start signed out, and none is made in its place until
  you forget it, since the vendor's object it points to would be left behind. A run still going when the server
  starts that was handed the sign-in, which now does not open (or whose sign-ins file can't be read or is damaged), is
  not taken up: it is stopped (or, its process already gone, never opened again) and ends failed ("This server can't
  read the run's browser sign-in (its seal key changed or is missing, or the sign-in is damaged): …"), and its rows are
  not read, since what it says could repeat the pointer, which the server could not cut. Once the sign-in opens again
  (the right seal key back), its rows are read and shown, cut of it. A run that had already ended keeps how it ended,
  but while the sign-in does not open none of what it said is served (rows, answer, output, error words, a review's
  reason, a workflow run's graph, and its files, `GET /runs/{id}/files` and each file, which answer 403 `forbidden`),
  it can't be continued, and what its end-of-run learning turn wrote is not checked, graded or merged (it waits as it
  was for a server that reads the sign-in). It is shown again, cut, once the sign-in opens. A run that was never
  handed the sign-in (one launched signed out since the key changed) is taken up as any other. That a run was handed
  it is kept in its `serve.json`; a launch that can't save that hands it none, and the run browses signed out. A run
  still going whose `serve.json` is there but can't be read or parsed (where its plane and that mark are kept) is
  hidden the same way when its agent's revision grants the browser, or can't be read: nothing else says which browser
  it ran on, so whether it was handed the sign-in is not known ("This server can't read the run's record (its
  serve.json is damaged or can't be read), …"). An ended run whose `serve.json` is damaged since is withheld the same
  way, its end kept. That mark is the SHA-256 of each pointer the run was handed (a list, one per pointer; never a
  pointer), and what a run was handed is read back by it alone: each hash matched to the agent's live pointer or a
  forgotten one (below). A run with no mark was never handed one. When any of its hashes matches no pointer that opens
  (one under another seal key or none, one the server's store no longer holds), the run is hidden or withheld as above,
  and shown again, cut, once every one does: nothing keeps that verdict, each server reads it anew. Forgetting the
  agent's other sign-ins never withholds it. A mark of any other shape (one an older build wrote, `true` or a single
  hash, or a damaged one) is read as handed some sign-in no one can name: the run is hidden or withheld, never served
  uncut, and forget waits for it while it goes. A run list's row for an ended run the server has not read (from its
  row and `serve.json` alone) serves its error (its details too) and review cut the same way, or withholds them in the
  same words, and withholds them when its `serve.json` is damaged. Its `held_by` still names a run that holds its
  lease, as a held one does.
  Never the pointer. `DELETE /v2/agents/{id}/sign-ins/{key}` forgets one: the pointer leaves the agent's sign-ins
  first, then the vendor's context or profile is deleted. A delete the vendor does not answer is said in the answer
  (`at_vendor: "not_deleted"`), and the pointer is forgotten all the same. It is `409 sign_in_held` while a run that
  was handed it is running, and for the vendor's settle window after such a run ends or parks (10 seconds on
  Browserbase, none on Kernel), since the vendor may still be saving it; `details.handed_to` names the run in both. A
  run parked longer than that does not hold it. The message names the run, never the pointer. A forgotten pointer is
  still kept, sealed as it was, in the server's store, every one with no limit, until the agent itself is purged or
  deleted: never listed in `sign_ins`, never served, never handed to a run, never a sign-in a forget finds. It is kept
  only so a later server still cuts it from what a run that was handed it said: one that ended before the forget, or
  one opened again since on a new sign-in. Archiving an agent keeps its sign-ins; `DELETE /v2/agents/{id}` ([a
  purge](#purging-a-run-or-an-agent-made-here) of an archived agent made here, [a whole
  delete](#deleting-an-agent-another-system-owns) of one another system owns) forgets each, deletes at its vendor the
  object of every one whose pointer opens, those forgotten before included, then drops the pointers, and is `503
  unavailable`, for the next `DELETE` to finish, while a settle window still holds one or a vendor's delete fails.

<a id="monid"></a>
An agent is granted [monid](https://monid.ai)'s data endpoints on one key, `MONID_API_KEY`, by name:
`monid:<provider>/<endpoint>` (one, such as `monid:apollo/people/match`) or `monid:<provider>/*` (every endpoint monid
lists for the provider, at most 50). Each grant is read against monid's listing when the agent is saved, and pinned on
that revision with the endpoint's description, its input schema (`pathParams`, `queryParams`, `body`) and its price; a
provider or endpoint monid does not list, or a grant saved with no monid key, is refused at the save in words. An
endpoint monid prices by usage (every price but a flat per-call one: per result, per unit, metered, a per-unit matrix
or a tiered price) is pinned too,
named or from a wildcard, and the save's `warnings` name each one (`reason` `priced_by_usage`): "monid:<provider>/<endpoint>
is priced by usage: monid can't cap what it charges, so a call can cost more than its estimate and more than the run's
cap allows." What one such call costs is known only after it has run, and monid's `maxCost` checks only its estimate,
which such a call can pass. Which endpoints an agent may call is the control: grant them by name or by provider, and
set each to deny or ask in tool settings. Web search and fetch are built in (`web_search`, `web_fetch`): a monid endpoint
that searches the web or reads its pages is in one table (every endpoint of Exa, keenable, Parallel and SerpAPI, and
dataforseo's `onpage/content-parsing`; served in the OpenAPI document as `info.x-agentrun-serve.monid_web`). dataforseo's
`serp/google-organic` is not in it: it gives Google's ranking for a location, which `web_search` does not return.
Each is `web_search`'s work but the page readers (`exa/contents`, `parallel/extract`, `keenable/v1/fetch` and dataforseo's
`onpage/content-parsing`), which are `web_fetch`'s. An endpoint's own row (`exa/contents`) comes before its provider's
(`exa`), which covers every endpoint of that provider. Granted beside the built-in tool that does its work, it saves with
a warning (`reason` `built_in_web`): "monid:exa/answer searches the web; web_search is built in, so the agent doesn't need
it." A provider's wildcard gets one such warning for the grant, in the console's words: "monid:exa/* grants exa's
endpoints other than exa/contents, which search the web or read its pages; web_search is built in, so the agent doesn't
need them." A run with that tool on is not offered it. An edit pins again. A workflow's nodes do not bind monid endpoints yet. Each pinned endpoint is a tool of its own on every
harness, named on the wire with `__` for `:` and `/` (`monid__apollo__people__match`), asked about by default, and set by
its own name or its provider's wildcard in tool settings.
Each run is paid per call from the monid workspace's wallet, and is sent once, never retried. An async provider's
run is read until it ends, about two minutes at most, and asked to stop at monid when the run stops or it outlasts that.
A refusal comes back as `{error, status?}` in words: the wallet too low (402), a workspace control such as its budget
(`BLOCKED`), `FAILED`, `TIMED_OUT`, the provider's own error (not charged). A provider's error is said in its own
words, as monid passes them through: a lone message as it is, any other body (a string, an `error` beside a `detail`,
a nested object) as compact JSON, so the field it wants reaches the model; cut of the monid key and of anything shaped
like a secret, and shown to 1,000 characters. A gateway's web page in place of an answer never reaches the model: a
provider's 504 page reads "the provider's gateway timed out (504); retry later" (not charged), and monid's own reads
"monid's gateway timed out (504): the run may have gone ahead at monid, and is not sent again" (its charge unknown,
counted at its hold). An async run whose reads keep failing (no answer, a 429 or a 5xx) for 30 s is asked to stop then,
not waited on to the two minutes; a stop monid does not take (a 409) reads the run once more, and one that has ended
answers as it ended, its output and cost. The model reads each answer as JSON cut at
60,000 characters, the whole of it then filed under the run's `work/evidence/monid/`. A file an answer names (a
`download_link` in its output, on monid's own storage) is saved in the run's files under `media/` before the link expires,
with no shell needed: images, audio, video and `.glb` models, at most 16 an answer and two minutes in all, by the download
`web_save` makes (public addresses alone, on every redirect, and its size limit). The answer then begins with
`saved_files` (`file`, `path`, `bytes`, `content_type`) and, for a file that was not saved, `unsaved_files` (`file`, and
why as `refused` or `error`); `file` is its place among the answer's download links, from 1, and neither list repeats a
link; a save that fails never fails the call, and nothing is sent to monid again or charged for it. An answer carries what monid
charged (`cost`, in dollars), and that charge is the run's spend: booked once in the run's own records as a tool cost
(`agentrun.tool_cost`: `tool` the endpoint's name, `charged_by` `"monid"`, `usd`), shown in its timeline on a line of its
own (`Tool cost: monid charged $0.0260 for monid:apollo/people/match`) and summed into its cost, the total its
[spend cap](#spend-cap) reads, and `/usage` grouped by meter shows it as its own meter, `tools`, apart from `tokens`.
Each run is marked in the run's records before it is sent, a fixed-price endpoint's (a per-call price, its flat fee
included) at its pinned price, and its approval card shows that hold; its charge settles the mark. Once the cap lets it
go, its price is read again from monid (an inspect, which monid does not charge), and it is sent with monid's price now
as `maxCost`, so monid refuses it unrun if it estimates it higher, and it is never booked past its hold: one monid
prices lower now is sent at the lower price, and one monid prices above its pin is refused unsent and uncharged,
"<name> was not sent: monid now prices it at $X a call, above the $Y it was pinned at when the agent was saved. A
call is never sent above its pin." An edit carries a grant's pin, so it does not take the new price. One monid has
moved to usage pricing since the save, and a per-unit matrix or
tiered price an older save pinned as a fixed price, gives its mark back unsent and goes as an endpoint pinned as priced
by usage does, below: held at monid's estimate for its input, never at the stale pin. A call of an endpoint pinned as priced by usage is held at monid's estimate for the call's own input
instead. Its approval card reads "Priced by usage: monid estimates the cost when the call runs, and can charge more."
(`pending.price` `"priced by usage"`), and monid is sent nothing while the call waits. Once the call may run (after
the person's allow, or at once when it needs no ask), the call is first sent with `maxCost` 0, which monid refuses unrun
and uncharged, naming its estimate; that estimate is the hold, and the call is sent with it as `maxCost`. That read is
itself a paid step of the call, marked at $0 on the run's ledger before it is sent (a crash while monid holds it leaves
its charge unknown, as any cut call's) and given back when monid refused it unrun; a read monid ran (an estimate of $0,
which `maxCost` 0 lets through) is the call, settled at its charge. Under a cap, a read that ends with its charge unknown
(no answer, or `FAILED` with no cost) stops the run at once, "monid may have charged for <name> and did not say how
much, so this run's cap can't be kept; the run stopped": its $0 hold bounds nothing. Its charge can pass the estimate: then it is booked
as charged and logged ("monid charged $X, more than the $Y held"), and the run goes on while its charges fit its cap; one
that takes them past it stops the run at once in the cap's words ([Spend cap](#spend-cap)). A mark a crash left unsettled leaves the run's cost unknown, as a
model request a crash cut does, and its cap counts it at its held figure, never $0. A run that may have charged and says
no cost (`FAILED`, `TIMED_OUT`, one stopped by the run or the wait, one whose sending failed) books an unknown charge,
never $0: the run's cost reads `null`, and under a cap it counts at its held figure, the bound the cap let it go at, as
a crash-cut mark does, so the run goes on while its cap allows, in its process and in one opened again from its store;
one monid says it did not charge (refused as sent, `BLOCKED`, `STOPPED`, the provider's error) books nothing. Under a
cap, each endpoint's call is held as a model request is: unless what the run has spent plus what the call is held at
fits its `max_cost_usd`, or when the spend is unknown, the call is refused with a `spend_cap_reached` error the model
reads, naming the endpoint, its hold and the cap, the run pauses on its cap, and the call is never sent (one priced by usage has had only its estimate read). Runs go one at a time under a cap, and on
claude-agent and codex the check holds each model request still in flight at its worst case. A run sent holds its
figure until its charge is in, on every harness: a model request checked meanwhile counts it beside what the run has
spent, and a run that fails without an answer counts at it. Every harness calls an endpoint as a host tool in the run's
process, where a call a crash cut off is answered interrupted, never sent again. The key is a secret like the model
keys: a run's process gets it over its pipe, never in its environment.

## Tool keys

A tool's key comes from one of two places. The server's own environment, through its launcher: `FIRECRAWL_API_KEY`,
`PARALLEL_API_KEY`, `MONID_API_KEY`, `BROWSERBASE_API_KEY` and `KERNEL_API_KEY` are among the secrets it hands the server over its pipe. Or the page, by name:
`PUT /v2/settings/tool-keys/{id}` with `{values: {NAME: "..."}}` saves one, field by field (`firecrawl` takes `FIRECRAWL_API_KEY`, which unlocks `web_search` and `web_fetch` and is
the first key their `auto` asks, `parallel`
`PARALLEL_API_KEY`, `monid` `MONID_API_KEY`, `browserbase` `BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID`,
`kernel` `KERNEL_API_KEY`, `typesafe` `TYPESAFE_API_KEY`, which unlocks Jev's decisions, `decisions.jev`), and `DELETE` forgets it. A model
provider's key is saved the same way (`anthropic`, `openai`, `particle` and `openrouter`, each `kind: "model"`, the others
`"tool"`): a run gets only its model providers' keys, and with no `AGENT_MODEL` a key gives the
default model ([models](#models)); its `harnesses` are pi and the harnesses that talk to that provider's API (OpenAI's:
codex and opencode; Particle's, Pi only; OpenRouter's, all four), of
those this server runs or would run once the key is set, so a row names them before it is saved: one left out is one
this server cannot run for another reason (not installed, not the pinned build, more than this host's memory). `GET
/v2/settings/tool-keys` lists each key, what it unlocks and the harnesses that run that, and each field's `set` and
`source` (`server`, `stored` or null): never a value, nor any part of one. `unlocks` holds only what capabilities show
this server binds, its `tools` and `workflows.decisions.providers` (as `decisions.<id>`): a key whose tools it binds
none of still lists, with nothing in `unlocks`. A field the server is started with is the server's, and wins: saving
it is `409 key_set_by_server`. A value is text of at most 1024 bytes with no control character (`422` otherwise).

A key is checked against its provider before it is kept, with one call that costs nothing, given 5 s: monid's
discover of one result, Parallel's list of monitors, Browserbase's list of projects, Kernel's list of browsers (at most
one) and TypeSafe's list of models (at `BROWSERBASE_BASE_URL`, `KERNEL_BASE_URL` or `TYPESAFE_BASE_URL` when the server
is started with one). A key the provider refuses (401)
is `422 input_invalid`, its field's reason `refused_by_provider`, in plain words with the provider's first sentence
(`Monid refused this key (401: Invalid API key format)`) and never any of the key, and nothing is kept: a key saved
before stays as it was. Otherwise it is kept, and `GET` gives its row a `check`: `{state: "accepted", at}`, or
`{state: "not_checked", reason, at}` when the provider would not answer the check (403: a key scoped away from that
call may still work for its tools), did not answer in 5 s, could not be reached, answered a redirect (never followed,
so the key goes nowhere else) or something else, or has no call that costs nothing. A tool's key the server is
started with is checked once as it starts, with the same call, in the background (the start never waits on it): its
row's `check` is `accepted`, `not_checked`, or `{state: "refused", reason, at}` (`Browserbase refused
BROWSERBASE_API_KEY (401: Unauthorized) when this server started: set the right one where AgentRun starts, then
restart it`), and a tool that needs a refused key reads unavailable in capabilities with the same words. `check` is
null when the key is not set, or is the server's and its check has not answered yet; a key saved before this server
checked keys reads `not_checked`, and is checked when saved again. A model key the server is started with is not
checked here: a run on a refused one fails at its first request, saying so. A save of Browserbase's project id alone sends no key, and leaves its
check as it was. A save whose check is still waiting when the server begins to close keeps nothing (`503
unavailable`, while its connection lasts): the check stops waiting, and the server's lock, released at close, may be
another server's by then. Under `--faux` a key is checked only against the fake its runs are given (`fauxMonid`,
`fauxParallel`, `fauxJev`); with none it is `not_checked`, and nothing reaches the network. A key the server starts
with is checked under `--faux` only against a check's own fake (`fauxBrowserbase`, `fauxMonidCheck`, `fauxKernel`), so the fakes the runs use see the
runs' calls alone; with none, its `check` stays null.

A saved key is kept only as ciphertext: AES-256-GCM in the server's store, each value bound to its field's name, under
the seal key `AGENTRUN_SEAL_KEY`, which only the server opens it with. A run's process never gets the seal
key. With `AGENTRUN_SEAL_KEY` not set, the server keeps it in `seal/seal.key` in its data directory, beside the store,
making it at the first start: 32 random bytes in base64, 0600 in a 0700 directory, and one another user can read is
refused, not changed. It lives and dies with the data (a disk, a volume): back it up with the data directory, and keep
the two together. The store records the key's fingerprint (an HMAC of a fixed label under the key, never the key), and
the server, every runner and `import` check the key they hold against it: a store whose secrets were sealed with another
key does not start ("this store's secrets were sealed with another key; hand the server the original
AGENTRUN_SEAL_KEY"), and no key is ever made over sealed secrets, so a lost `seal.key` is never replaced by a new one.
The same holds on Postgres: a second machine with another key refuses. Only the server's start makes the key; a runner
reads it from `AGENTRUN_SEAL_KEY` or the data directory, never makes one, and is refused without one. Set
`AGENTRUN_SEAL_KEY` explicitly, the same in every process, and keep it.

A stored value that does not open is never a reason not to start. It reads `set: false, stored_unreadable: true`, and
`reenter` names those fields with why: `seal_key_changed` (sealed under another key) or `file_unreadable`. The log says
so once, naming the condition and the file, never a value; a `PUT` of the value seals it again under the current key.

A saved key is read by name like one the launcher hands over, and the launcher's value wins for a name it holds. A run
gets the saved keys at its launch, on its claim's own environment (a workflow run's `PARALLEL_API_KEY` too), never in
any process's environment, and never the seal key. No restart: a `PUT` or `DELETE`
answers once capabilities, a save's checks and a run's checks see the change, in milliseconds. No harness reads a tool
key, so a key leaves what each harness offers as it is, and the harnesses are not checked again. A run already
running keeps what it was handed; the next run started, or a run's process started again, takes what is saved then.
`BROWSERBASE_PROJECT_ID` is on the launcher's list for this, as every field a person may save is. Capabilities name each
tool's key (`tools[].key`, a `GET /settings/tool-keys` id; for `browser` its vendor's, `kernel` where Kernel is picked or resolved, else `browserbase`), so a page can link a tool's
missing names to where its key is saved. `agentrun-serve import` opens the saved keys in its data directory too and
cuts each out of what it writes, as it cuts a key-shaped variable of its environment; one that does not open there is
not known, so not cut, and the import says so.

### 1Password

A server connects one 1Password service account, so its owner keeps secrets in 1Password and grants them to runs by
reference, never by copying a value. The connection is the `onepassword` row (`kind: "vault"`, under Vaults in
Settings → API Keys), whose one field is `OP_SERVICE_ACCOUNT_TOKEN`, 1Password's own name for it. It is set any of
three ways: saved on the page (`PUT /v2/settings/tool-keys/onepassword`, the owner's session, as every key); set where
the server starts (the launcher holds it apart like every secret, and it wins); or on the server's host, the token on
stdin and never an argument:

```sh
agentrun secrets connect 1password < token-file          # runs the installed server's own command
agentrun-serve secrets connect 1password --data DIR < token-file
agentrun-serve secrets disconnect 1password --data DIR
```

The host command opens the store as the server does, so it refuses one a running server holds: with the server up,
save the token on the page. Either way the token is checked by signing in with it (a read of the vaults it sees, given
15 s), kept only when 1Password accepts it, and sealed like any saved key. A refusal says 1Password's words, never the
token. No run is ever handed the token: it is the server's own secret, beside the seal key.

The server reads 1Password through its official SDK, `@1password/sdk` 0.6.0 (MIT, 146 KB) and its core
`@1password/sdk-core` (MIT, 15 MB of WebAssembly, no native binary). It imports the SDK only when a token is checked or
read, so a server with no 1Password never loads it. `AGENTRUN_1PASSWORD_FAKE=<fixture.json>` answers from a fake with
the SDK's own shapes and error classes instead (`src/onepassword/fake.ts` documents the fixture): for tests and for
trying it with no vault. Swapping the fake for 1Password is unsetting that variable and saving a real token.

#### References in an MCP server's headers

An MCP server's saved headers (`auth.type` `headers`, or a `bearer` token) may hold 1Password references in place of
values. The server keeps the references, never a value, and resolves them each time it sends them:

```sh
curl -X PUT "$BASE/v2/settings/mcp-servers/linear" -H 'content-type: application/json' --cookie "$OWNER" \
  -d '{"url": "https://mcp.linear.app/mcp", "auth": {"type": "headers", "headers": {
        "Authorization": "Bearer op://Agents/Linear/credential",
        "X-Region-Key": "op-env://<environment-id>/REGION_KEY"}}}'
```

- A header's value is a reference whole (`op://vault/item[/section]/field`, 1Password's own syntax with its
  `?attribute=` and `?ssh-format=` queries, or `op-env://<environment-id>/<VARIABLE>` for a variable of a 1Password
  Environment), or `Bearer ` and a reference. Anything else is a value, sent as it is.
- Only the owner's session saves a reference, on a shared server. The API token, a workspace's server, a `per_run`
  server, a `github_app` server's headers and a run's `mcp_auth` are refused one in words: there, it would let whoever
  sends it read the vault.
- The save and a preview list the server's tools with the values, resolved on the server for that one listing. A
  reference 1Password refuses refuses the save, by header name.
- A run's claim resolves them as it opens the server, then again at each call. Values are held in the runner's memory
  for that claim alone, at most 5 minutes before they are read again, and dropped when the claim ends; each is cut from
  the run's journal and what it shows from the first byte. An Environment is read once a claim, and only the variables
  named are kept.
- The run's timeline has one row per header the first time it is granted or refused, by name only:
  `Granted authorization from 1Password (mcp:linear)`, or `Refused …: <why>`.
- Fail closed: a token 1Password refuses (revoked, expired) or 1Password out of reach drops every value the claim
  holds, and the server's next call is refused unsent, naming each header and why; it is tried again 30 s later. A
  rate limit refuses what the claim does not hold yet and keeps what it does. A value shorter than 8 characters is
  refused: it could not be cut from what the run writes.

#### Keys for a pane's commands

The owner grants 1Password values to agents' panes by name: `PUT /v2/settings/secret-grants` with
`{"grants": [{"agent": "<agent id, or *>", "name": "GH_TOKEN", "reference": "op://Agents/GitHub/token"}]}`, or the
**Granted to panes** list under Vaults in Settings → API Keys. None is granted by default, and only the owner's session
changes the list. An agent's own grant of a name wins over one to every agent.

On a workspace with its own disk (EXPERIMENTAL, `POST /v2/workspace/disk`), a pane's computer holds its agent's
workspace at `/workspace` and reads the disk's `desk/` and `repos/` at `/ws`, read-only, and no other folder: no other
agent's workspace and no run's files. It can share notes through `desk_write`. To propose a change
to pane instructions, save a note such as `desk/proposal.md`. A workspace editor can review it and update
`desk/AGENTS.md` or `agents/<agent>/AGENTS.md` through the workspace disk files API. The tool also reserves
the `CLAUDE.md` fallback in both folders. Review existing instruction files before reusing a disk from an earlier
version. Every pane reads `desk/`, so such a pane cuts every granted value, whichever agent's, from what it shows; its
commands are still given only its own agent's names. A computer made before the server was upgraded to this keeps the
whole disk at `/ws` until it is released.

On each computer acquisition the Codex pane starts its installer and execution server with a new home and
temporary directory outside `/workspace`. A person's `!` command runs under `bash -c` without login scripts.
The runner supplies the pane's own configuration and MCP servers. Files in the computer remain editable, including
project instructions and startup files. Commands run **inside** the sandbox can still read or execute those files.
Treat the whole folder and any exported Git history as untrusted until reviewed. See
[project checkpoints](../../docs/source-sync.md#project-changes-and-sync-conflicts) for what a new managed run receives.

In a pane (pi, Claude Code, agy, Codex), a command asks for granted names:

```sh
agentrun-secret exec --keys GH_TOKEN -- gh api user --jq .login
agentrun-secret exec --keys GH_TOKEN,LINEAR_API_KEY -- ./sync.sh | tee out.txt
agentrun-secret ls        # the names granted to this agent
```

The pane's tool bridge finds `agentrun-secret exec --keys … --` in the command it is sent, reads the values through the
run's claim, and runs the command in the sandbox with them in that process's environment alone: never in the CLI's
environment on the runner, never in a file. Pipes and chains in the same command see them. Each value is cut from the
run's journal and timeline before the command starts, and each grant or refusal shows on the timeline by name
(`Granted GH_TOKEN from 1Password (pane)`). A name that is not granted, a value 1Password refuses, or any other use of
`agentrun-secret` refuses the command by name, and nothing runs. Codex runs its commands through its own exec-server in
the sandbox, whose stdio the runner relays: the relay finds the same syntax in each command Codex starts there, and in a
person's `!command` and a view's command (the session's front), and does the same. Where the sandbox's shell is sh, as a
hosted box's is, a command that uses `agentrun-secret` runs under bash, since sh takes no function of that name; every
other command runs as Codex sent it. A command whose keys 1Password has not answered in 30 s is refused, so it holds up
no command after it, and an answer after that gives no command a value: each name shows on the timeline as refused
(`1Password answered after its command was refused at its deadline`), never granted.

What the pane shows holds no value either. At each claim, before the pane serves anything, the runner reads the value of
every key granted to the agent and cuts it from then on, so a key an earlier claim's command saved in the agent's
workspace (which outlives the claim) is cut too. No command gets a value it did not ask for, and the timeline names only
what commands were given. The bridge puts each value as `*`s of its own length in what it shows the CLI: a command's
output and a file the CLI reads to show its model. So neither the CLI nor its model gets it. A read the CLI makes to edit
or write a file gets the file as it is, so an edit never writes `*`s over a key. A terminal pane's screen (Claude Code,
agy) and pi's lines to a person's pi are cut the same way before any viewer, or the screen kept for the next viewer,
gets them, and a dialog a person answers is answered with what it hid. A Codex pane's commands are cut the same way on
their way back: each chunk of what a command prints through Codex's exec-server relay, and a person's `!command` or a
view's command run by the session's front, so Codex's model, its rollout and the TUI never get the value. A file Codex
reads itself (an @-mentioned file or a patch's read) is refused if it contains a held value; any other file is returned
as it is, so a patch never writes `*`s over a key. That
cut also finds a value the CLI colours,
wraps or indents, or puts in a terminal link. The value stays as it is in the sandbox: a file a command writes holds it,
and the next command that asks for the key gets it again.

A pane is told the names it may ask for: its instructions end with a generated "Keys" section (`Keys: GH_TOKEN,
LINEAR_API_KEY.`, and the command), read from the grants at each claim. It holds names only, never a reference or a
value. An agent granted nothing gets no such section.

#### A run's own token

A host that keeps one service account per workspace (a hosted backend in front of this server) starts each run with
its workspace's token instead: `onepassword_token` on `POST /agents/{agent_id}/runs`, `POST /runs` or a message
(`capabilities.features.run_onepassword`). It is a launch secret, as `model_key` is: taken off the body before anything
reads it, sealed with the run's launch, erased when the run ends, and never in the run's saved body, its timeline, its
view, a log or an Idempotency-Key's fingerprint. Each claim of the run opens it and carries it into the run's redactor
before any command runs, so the token, its base64 and its hex are cut from what the run writes. By default every shell
command of the run (bash, a background command, a computer's shell, a pane's commands) gets it as
`OP_SERVICE_ACCOUNT_TOKEN` in that command's own environment, and the box image's `op` (the 1Password CLI's shim) signs
in with it: `op read op://Vault/Item/field` and `op run -- cmd` work as they do on a laptop. Nothing writes it to a file,
the image or the run's folder. A bash policy or [strict command grants](#strict-command-grants) withholds the token
from commands. A command that runs at the disk (bash in a run with no computer) gets no 1Password key either, and the
agent is told that 1Password needs a computer. The runner uses the run's token for 1Password references such as MCP headers and pane grants.
If a run supplies its own token, it takes precedence over the server's `OP_SERVICE_ACCOUNT_TOKEN`.
An API-only server (`AGENTRUN_API_ONLY=1`), which hosts many workspaces, never reads with its own token: a run there
that brings none reads no 1Password, and its commands get no `OP_SERVICE_ACCOUNT_TOKEN`. Its runners learn it from the
store, where the server holds it at start. A self-hosted server keeps its own token for runs that bring none.
A message that brings a token replaces the run's from its next claim on, for its commands and its 1Password references
alike; one that brings none keeps it. A message with an empty one (`"onepassword_token": ""`,
`capabilities.features.empty_run_secrets`) leaves the run with no token from its next claim on, where one that leaves
the field out keeps it. A run that ended has its token erased with its launch secrets, so a message that
opens it again brings the token afresh. The runner that claims the run reads the token, so while a runner of a release
that does not know it is there, a start or a message that brings one is 503 `unavailable` and
`capabilities.features.run_onepassword` is false.

## MCP servers

Add a remote MCP server once, with its credential, and see its tools before you keep it. An agent that grants one of
its tools calls it on pi and on claude-agent ([below](#agents-call-a-servers-tools)). Which kind of server to choose for a
service's CLI, and why its token never goes in the box: [Give an agent tools](../../docs/connect-tools.md).

```sh
curl -X POST "$BASE/v2/settings/mcp-servers/preview" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"url": "https://mcp.example.com/mcp", "auth": {"type": "bearer", "token": "..."}}'
curl -X PUT "$BASE/v2/settings/mcp-servers/example" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"url": "https://mcp.example.com/mcp", "auth": {"type": "bearer", "token": "..."}}'
```

`POST /v2/settings/mcp-servers/preview` takes `{url, auth}` (or `{name}` for a saved server) and connects over
Streamable HTTP with the official MCP SDK client (`@modelcontextprotocol/client`): the 2026-07-28 revision first, a
2025-era server through its `initialize`. It answers the revision agreed (`protocol`), the server's `server_info`, any
`instructions` and every tool `tools/list` gives, all pages, each with its name, title, description, `input_schema`,
`output_schema` and `annotations` (the server's own claims, not checked). It stores nothing. `auth` is `{type: "none"}`
(or absent), `{type: "bearer", token}` (sent as `Authorization: Bearer <token>`) or `{type: "headers", headers: {Name:
value}}` (up to 8). An `oauth` server is signed in to first ([below](#signing-in-with-oauth)), then previewed by name.
`url` is `https`, or `http` on loopback; a loopback URL (either scheme) is taken only on a server started with
`AGENTRUN_MCP_ALLOW_LOOPBACK=1` ([start-time switches](#start-time-switches)).

A server advertising MCP resources also lists three AgentRun-generated read operations, including when it has no
tools: `agentrun_list_resources` (`resource: "list"`), `agentrun_list_resource_templates` (`resource: "templates"`)
and `agentrun_read_resource` (`resource: "read"`). The first two take `{}`; read takes `{uri}`. They are granted,
pinned and gated like tools, using the same destination credential, but dispatch MCP resource methods. URIs are
passed to that server rather than fetched directly. Resource lists include all pages within 500 entries, 1 MiB
and one call deadline; exceeding a bound fails without a partial list. Text uses the ordinary answer filing and
credential scrub. A binary resource containing a connection credential is withheld. These three names are reserved:
an upstream ordinary tool with one of them makes preview or save fail. A name alone never grants resource authority.

### Composio

Composio is an MCP server like any other, so it needs no adapter of its own. Settings → MCP servers has a Composio
preset: you give your Composio API key, a toolkit (`github`, `slack`...), the actions to grant (picked from the
toolkit's list) and a server name, and the server has Composio make a managed MCP server for them, then saves it as an
ordinary MCP server with the key sealed as an `x-api-key` header. `POST /v2/settings/mcp-servers/composio/tools`
`{api_key, toolkit}` lists the actions, and `POST /v2/settings/mcp-servers/composio/toolkits` `{api_key}` lists the
toolkits Composio offers (`{toolkits: [{slug, name}]}`, by name) for the console's toolkit picker, and, to the
console's page alone (never an API token), the ACTIVE accounts the key's project has connected already
(`connected: [{toolkit, user_id, auth_config_id, account_id, label?}]`), which a save stands on by naming its toolkit,
`user_id` and `auth_config_id`;
`PUT /v2/settings/mcp-servers/{name}/composio` `{api_key, toolkit, tools, user_id?, auth_config_id?, price_usd?}` makes
and saves the server. In place of `api_key`, `"api_key_env":
"COMPOSIO_API_KEY"` or `"AGENTRUN_COMPOSIO_API_KEY"` (in the save and both listings) reads the key from that variable, as the server and each runner were started with it, at each use and keeps no copy: the
way an [API-only](#api-only) server's token saves one and lists the toolkits and their actions, scoped to a workspace or not. That key is only ever sent to Composio's own origin, fixed in
code, so a server saved so whose address is anywhere else is refused by name and sent nothing. The body names no
address or headers (`422 not_allowed`): Composio answers the address. When the toolkit needs your account and `user_id`
(default `agentrun`) has none active, the answer's `connect_url` is Composio's page to connect it; nothing here signs
in. The server and its connect link are made against the toolkit's Composio-managed auth config (found, else made), or
against `auth_config_id`, one you already have at Composio (your own OAuth app's, say): it is read first, and one
Composio doesn't know, of another toolkit, or disabled is `422` under `auth_config_id` before anything is made. From
that save on it is yours: no delete or later save removes it, even when AgentRun made it for this or another saved
server. `price_usd` (0 or more, as a `prices` value) is what each call costs you: every granted action is saved at that
price, so a call is held under its run's cap and booked as the run's tool cost (its trace span's `usd`, the run's
`cost.usd`), as any priced MCP tool's. A re-save that names no price keeps the server's prices for the actions it still
lists. Composio's server can leave out an action it was allowed (it did for `HACKERNEWS_GET_FRONTPAGE`), so the answer's
`not_served` names any chosen action the saved server doesn't list. These routes are the owner's session alone.

A refresh of a saved Composio server also reads its account at Composio, and every read of the server then says it as
`composio_account: {state, labels?, checked_at}`: `connected` with each account's label (its alias, else the name
Composio shows, else its word id; never its id or a token), `pending` while its connect link is unfinished, `expired`,
`none`, or `unknown` when Composio didn't answer. Only an account Composio names as the server's user's is the server's,
for its state, its label, a save and a trigger alike: one answered as another user's, or with no user at all, never is,
and the user connects one again. A per-run server has none; an empty recorded user reads
`unknown`. The API token sees `composio_account` too, in a server's full read: its label may be the account's email.

A saved Composio server is gated, approved and shown on the Timeline as any MCP server's tools are, "not metered" until
you price them (`price_usd`, or the server's `prices`). Composio's own meta tools stay refused, and the helper actions
that connect an account are left off the server's address. Deleting the server in Settings deletes what its save made in Composio too, with the saved key: the Composio MCP server, the connected account its connect link started (the link with it) and the auth config it made (Composio's "already gone" is fine). What another saved server uses is kept until the last of them goes, and what was there before the save (an auth config or account you had) is never deleted. The `DELETE` answers `200 {deleted: true, composio: {removed, note}}`: the note says what it removed, what it kept and why, and, when Composio refuses or does not answer, what is left to remove in Composio yourself (`removed: false`; the server is still forgotten here). The console shows it. A save that fails removes in Composio what it made there and never what it found, and its error names what is left when Composio refuses that too (a 422 on a field says it in `details.composio` as well). A save over a preset server removes, once it is saved, the Composio MCP server its earlier save made, and what that save made and the new one no longer stands on (the account of another `user_id`, the auth config of another toolkit), with the key it was made with, unless another saved server uses it, and answers `composio: {removed, note}` saying so. An ordinary `PUT` that moves a preset server to another address makes it another service's server: it removes what the preset made for it in Composio as its delete would, and answers `composio` too. While Composio triggers use the server, that move, and a preset save over it as another `user_id` or auth config, are refused as its delete is (`409 composio_in_use`, naming them). Preset saves and MCP server deletes run one at a time, so a delete never removes what a save in progress reuses; an ordinary save of a preset server lists its tools at once and takes its turn only to write the server and clean up.
[Connect Composio tools and triggers](../../docs/tutorials/composio.md) walks through the preset and a Composio
trigger in the console, with each step's API call.

#### One Composio server, an account per run

A preset server is saved for one Composio user. To let each run act as its own person's account instead, save it with
`user_id: "per_run"` (a word reserved for this, never a Composio user id): the server keeps no user and no connected
account in its address, looks up no account and makes no connect link. Composio refuses an address that names no user,
even to list its tools, so the save, a refresh, a preview and an agent's save list them as `agentrun~tool-listing`, a
user no save or run can name, never stored and never used for a call. Each run then names the account its calls of that
server run as, in `mcp_auth` on its start or on a message:

```sh
curl -X POST "$BASE/v2/agents/$AGENT/runs" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"input": {"content": "..."}, "mcp_auth": {"mail": {"composio_user_id": "user-1234", "connected_account_id": "ca_abc123"}}}'
```

`composio_user_id` is a Composio user id; `connected_account_id`, optional, is one of that user's connected accounts
(`ca_...`), and without it Composio picks the user's account for the toolkit. Each request to the server carries that
user and account, the Composio key staying the server's own. The binding is kept as a `per_run` server's headers are:
sealed into the run's launch, erased from the store by the write that ends the run, never on the server's row, the
run's view, its timeline, its trace or a log line, and its values are cut from whatever the run shows. A message's
binding replaces the run's for the turn it starts. A run that names no account is not offered the server's tools (on
Codex, its calls of them are answered, unsent, that it was handed none), so a per-run server never calls as a default
account. A malformed user or account is `422 input_invalid` at
`mcp_auth.<server>.composio_user_id` or `.connected_account_id`, and so is a binding to the preset's default user
`agentrun` (`not_allowed`: the user single-user preset servers call as); headers for such a server, or a binding for any
other server, are `422` at `mcp_auth.<server>`, and no run starts. A per-run server makes no Composio trigger: a trigger
runs as one account. A server saved for one user before this mode keeps calling as that user.

The server seals the run's workspace (including no workspace) and the saved Composio server ID with the binding.
The runner refuses reuse outside that context, even on a shared server or a copied launch. This check cannot establish
workspace membership. The authenticated backend must authorize each user and account for the workspace before
supplying them. Upgrade both the server and runners for these checks. Older bindings keep their previous checks
until replaced. Existing accounts keep their IDs and require no reconnection.

With `user_id: "per_run"`, whoever can start a run chooses its Composio user, so the host owns which user each run
binds: it binds each run to its own person and never takes the ids from that person. The API token never binds a run to
a Composio user the owner calls as here, in any letter case: the user any preset server the owner saved calls as or
its kept account stands on (not one the token saved, and not a per-run one), `agentrun`, and the tool-listing user.
On a start, an inline start, a launch hook's firing start and a message, the
token's binding of one is `422 input_invalid` at `mcp_auth.<server>.composio_user_id` (`not_allowed`), and nothing is
written: no run, no new binding, and a firing stays as it was. The owner's users are read at each request, so one the
owner connects after a token's run started is refused from then on. The seal marks each binding with who handed it
(the token or the owner's session), and each claim reads the owner's users again: a token's binding of a user the owner
has connected since has its calls answered, unsent, that the user is the owner's, until a message hands `mcp_auth`
again or a new run starts. The owner's session binds any user, the owner's own included, but `agentrun`: no caller
binds a run to the preset's shared default user (`422 not_allowed`), so a run that forgot its own never lands there. On
an [API-only](#api-only) server every caller is the token: the same users are refused, at the request and at each claim whoever handed the
binding, and a named account must be one Composio lists under the run's user.

What this leaves open: a per-run server lends the install's Composio key to whoever starts a run, and a token can still
name a user the owner connected directly at Composio (the dashboard, or another client of the same Composio project),
outside this install, which no record here names. Save a per-run server only on an install whose token callers own
that Composio project's users.

Upgrading: a run sealed before the mark, in flight across the upgrade, whose binding names a user the owner connects
here has its calls of that server answered, unsent, in the same words at its next claim, since nothing says the owner
handed it: a message that hands `mcp_auth` again (the owner's session, for the owner's user) marks it, or start a new
run.

What can go wrong, told apart:

- `403 forbidden` with `details.console_url`: the API token sent, dropped or changed a credential, which only the
  owner's console saves, or saved over or deleted a server the token did not save (the owner's, sealing a credential or
  not), which only the owner's console changes or deletes. The link opens Settings → MCP servers with the form filled in
  (name, URL, kind of credential, toolkit; for a saved server, its Change form), never the credential. A URL that could
  hold one is left out. An [API-only](#api-only) server has no owner's session and serves no console: its `403` has no
  `details.console_url`, and a save over or delete of a server the token did not save says to use another name. A
  credential's value from the token there says what it can send instead: a `per_run` server whose runs hand it in
  `mcp_auth`, or a Composio key named by `api_key_env` (a Composio listing's `403` names `api_key_env` alone).
- `412 precondition_failed`: the server changed while the save or delete ran (another save, a sign-in, a removal), so
  nothing was written over it: read it again and try again. An owner's save that lands while the token's save or delete
  of a server it saved is under way makes the server the owner's, and the token's is this `412`.
- `422 auth_required`: the server answered 401 or 403. `details.auth` is `oauth` when it names protected-resource
  metadata (in its `WWW-Authenticate`, or at `/.well-known/oauth-protected-resource`), else `bearer`.
- `422 not_mcp`: the URL answered, but nothing it answered was a JSON-RPC reply (a web page, a JSON API, a 404).
- `422 input_invalid`, field `url`, reason `redirect`: the server answered a redirect. None is followed, so a
  credential goes only to the address you gave; the message names where it points.
- `424 upstream_failed`: the server could not be reached, did not answer within 15 s (30 s for the whole listing),
  answered 5xx or more than 4 MiB at once, or failed to list its tools; `details.status` is its HTTP status, if any.

A server is kept with at most 2000 tools and 4 MiB of tool names, descriptions and schemas (room for a whole Composio
toolkit as large as GitHub's 1,332 actions): past either, the listing
stops at that page and the answer is `422 input_invalid` (field `url`, reason `too_many_tools` or `tools_too_large`),
naming the limit and how many tools were read.

`PUT /v2/settings/mcp-servers/{name}` previews the same way, then keeps the server: its URL, the tools it listed (the
snapshot an agent will be shown) and its credential. A name is lowercase letters, digits and dashes, starting with a
letter, at most 32, with no underscores, so `mcp__<server>__<tool>` splits one way. The credential is sealed like a
[tool key](#tool-keys): AES-256-GCM under `AGENTRUN_SEAL_KEY`, bound to the server's name and its URL's origin, in the
data directory's store, which holds no value in the clear. The server does not start without its seal key. A `PUT` that
sends no `token` (or no `headers`) keeps the sealed credential, as long as the auth type and the URL's origin stay the
same: a saved credential never goes to another origin unless you send it again.

Each saved server records where its tools come from, `source` and `toolkit`, which a template's `mcp` needs are matched
on at apply ([templates](templates/README.md#agentmd)). The source is what made the server, recorded when it is saved
and never read off its address or its name: the Composio preset records `composio` and its toolkit, a `github_app`
server is `github`/`github`, and any other is `url` with no toolkit until you set one (`toolkit` in the `PUT`, in
`POST .../oauth/start` for a server you sign in to, or Settings → MCP servers). A `PUT` with no `toolkit` keeps the
record, and `DELETE` removes it with the server. A record counts only for the server it was saved with: a server saved
again under the same name after a `DELETE` starts afresh.

`GET /v2/settings/mcp-servers` and `GET .../{name}` show each server with `credential`: `sealed`, `unreadable` (sealed
under another key, or damaged: a `PUT` with the credential seals it again) or `expired` (an OAuth sign-in whose refresh
its authorization server refused: sign in again), null for `auth.type` none. No read, log line or error shows a
credential; a server's error text is cut of the values sent before it is shown. `POST .../{name}/refresh` lists the
tools again with the saved URL and credential, keeps them, and answers `{added, removed, changed, server}`: `changed`
names a tool whose title, description, schemas or annotations differ. `DELETE .../{name}` forgets the server and its
credential. Capabilities' `features.mcp_client` says `transports: ["streamable-http"]`, the `auth` types, `at_rest:
"sealed"`, and `composio_per_run: true`: a per-run Composio server takes each run's own Composio account, named in the
run's `mcp_auth`. A backend in front of an API-only server reads it there, since that server does not serve the API
document.

### A credential handed with each run

Some servers take a credential made for one run (a token scoped to that run's job and its person) that no saved
server could hold. Save such a server with `auth: {type: "per_run", headers?}`: it keeps no credential, and `headers`,
when sent, are used only to list its tools now. Then hand each run its own as `mcp_auth` on the run's start
(`POST /v2/runs`, `POST /v2/agents/{agent_id}/runs`), one entry for each per_run server it calls:

```sh
curl -X PUT "$BASE/v2/settings/mcp-servers/gateway" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"url": "https://gateway.example.com/mcp", "auth": {"type": "per_run", "headers": {"authorization": "Bearer <a token to list with>"}}}'
curl -X POST "$BASE/v2/agents/$AGENT/runs" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"input": {"content": "..."}, "mcp_auth": {"gateway": {"headers": {"authorization": "Bearer <this run'"'"'s token>"}}}}'
```

A per_run save keeps no secret, so the API token may make it, as it may preview a server with a credential: the
credentials such a server receives are the ones each run's own caller hands it. The run's calls of that server carry
those headers, and only to the origin the server had when the run was started. The
credential is sealed into the run's launch record under `AGENTRUN_SEAL_KEY` (bound to the run's id), read at each claim, so
a resume, a restart or a lost lease uses it again, and erased from the store by the write that ends the run. It is never
in the run's saved body, its timeline, its view, a log line or an `Idempotency-Key`'s fingerprint (a retry with a new
credential answers the first request's run), and its values are cut from whatever the run shows.
`POST /v2/runs/{run_id}/messages` takes `mcp_auth` too: it replaces the run's credentials in the message's own write, so the turn the message starts (a
steer into a working run from its next model request, or a follow-up that opens an ended run again) calls with them.
An empty object (`"mcp_auth": {}`, `capabilities.features.empty_run_secrets`) leaves the run with none from its next
claim on, where a message without the field keeps what the run holds. A
name that is not a saved per_run server is `422` at `mcp_auth.<server>`, and no run starts. A run handed no credential
for a per_run server it calls is not offered that server's tools, and its timeline says which server was left out and
why; the next time the run picks up work after a message hands the credential, it has them. A message that hands it
while a turn is still going is not put into that turn, whose tools can't change: it runs as the run's next turn, and
the timeline says so. Codex keeps the tools its thread started with, so a Codex run keeps listing them, and their
calls are answered, unsent, that it was handed none until the credential comes. `POST .../{name}/refresh` lists
a per_run server's tools with no credential: save it again with `headers` for a server that lists only to a caller it
knows. The tools are those it listed at its save, so a server whose tool list varies by caller shows each run the saved
list.

### Grant saved MCP servers to one pane

A host can give a person's pane access to connected apps without editing the agent. Check
`GET /v2/capabilities` for `features.run_mcp_grants: true` and enable panes with
`AGENTRUN_EXPERIMENTAL_CODEX_TUI=1` on the server and runner. Start a pane
with a server token on `POST /v2/agents/{agent_id}/runs`. For example, this body grants two tools on
`issues` and every grantable tool on `docs`.

```json
{
  "input": { "content": "" },
  "pane": "codex",
  "mcp_grants": [
    { "server": "issues", "tools": ["list_issues", "get_issue"] },
    { "server": "docs" }
  ]
}
```

Each name must resolve to a saved server in the agent's workspace or a shared server. If the definition
already grants any tool on a server, its selection wins for that entire server. Otherwise repeated entries
combine, and each tool appears once. The pane keeps the selected tools from the saved listing at start,
including after a wake. Calls pass through the same tool settings and quotas as the agent's own grants.

Send per-run credentials separately in `mcp_auth`. A pane omits a server that requires a per-run credential
when none was supplied. The runner holds the credentials and serves the tools through the pane's MCP proxy.

A console session or a key created in the console gets `403 forbidden`. A non-pane start, an inline run,
an unknown server or an invalid grant gets `422 input_invalid`. A fresh start gets `409 agent_not_runnable`
if it would join a live pane and either start added servers. Retry with the original `Idempotency-Key` to
recover that run, or end the live pane before starting a new one.

### Signing in with OAuth

A server whose preview answers `details.auth: "oauth"` is signed in to by this server, which keeps the tokens: the
agent's machine never sees one. `POST /v2/settings/mcp-servers/{name}/oauth/start` with `{url, scopes?, client_id?,
client_secret?}` answers `{authorization_url}`, the page the owner opens. It runs the official MCP SDK's OAuth: the
server's protected-resource metadata (RFC 9728), then its authorization server's (RFC 8414); PKCE S256; the server's URL
as the RFC 8707 `resource`. The client is, in this order, the `client_id` (and `client_secret`) you give; else, signing in again to the same
origin, the client kept sealed from the last sign-in (so a pre-registered client's id and secret are given once); else this
server's client metadata document, `GET /v2/settings/mcp-servers/oauth/client.json`, when this server's address
(`AGENTRUN_PUBLIC_URL`) is public `https` and the authorization server takes one; else dynamic client registration.

The authorization server sends the browser back to `GET /v2/settings/mcp-servers/oauth/callback`, which takes no token:
its `state` is random, bound to the server's name, used once and good for 10 minutes (else `400`), and the PKCE verifier
never left this server. It finishes only in the browser that started the sign-in: the start's answer sets a cookie
for that sign-in alone (named by its state, so two tabs do not replace each other's; `HttpOnly; SameSite=Lax`, path
the callback, 10 minutes, cleared when it finishes), and a callback without it is `403` with nothing exchanged. So a
start must come to the address the callback is under: one that came to another (the console opened under another
name for this machine than the server's own address) is `409 wrong_origin`, with `details.open` the console's MCP
page there.
The redirect URI never changes with the address a request came to, so a registered client's stays valid. Behind a
proxy on a public https address, set `AGENTRUN_PUBLIC_URL` to that address and have the proxy pass the `Host` header
and `X-Forwarded-Proto: https`: without them a start reads as another address (or plain http) than the callback's,
and every start answers `409 wrong_origin`. For an MCP server whose URL is not loopback, every endpoint its authorization server names (and
every request to one) must be `https` and resolve to no private, loopback or link-local address, or the sign-in or
refresh is refused with words and nothing is sent. A loopback MCP server (a `127.0.0.1` or `localhost` URL) is taken only
by a server started with `AGENTRUN_MCP_ALLOW_LOOPBACK=1` ([start-time switches](#start-time-switches)), which says this is a local install: set it only on a machine you
alone use, since loopback is this machine's other services too. Without it such a URL is refused at the save, the preview
and the sign-in, in words naming the variable, and a runner never reaches one. The runner beside such a server reaches
one, never at that server's own ports (where it listens, and its public address when that is on loopback), which the
server tells it as it starts.

A runner in its own process (`agentrun-serve runner`, in the server's container or in a service of its own) takes the
variable from its own environment alone, never from the server, the store or the data directory. Started with
`AGENTRUN_MCP_ALLOW_LOOPBACK=1`, its runs reach an MCP server on its own loopback: the machine (or container) that runner
runs on, which is the server's only when they share one. So each such runner needs the variable and, at the MCP
server's address, a server or forwarder on its own loopback. Without the variable it is refused, whatever the server
says. Such a runner never reaches loopback at a server's own port: 7340 (where a server listens unless `--port` says
otherwise), its own `AGENTRUN_PUBLIC_URL`'s port when that address is on loopback, and the addresses the server keeps in
the store at each start (where it listens, whatever its port), read at each claim. Those addresses are all it reads of
the server; it says on stderr at its start that it takes the variable. For any runner, an MCP server, a refresh's endpoint or a calendar at a refused port is refused unsent, as at a
save.

An MCP server's URL is shown on every read as its origin and `/…`: its path and query are held as a secret, sent only to
the server itself, and sending the shown URL back for a saved server keeps the saved one. A loopback MCP server is a development-only exception: its
authorization server may name endpoints on the MCP server's own loopback host, exactly as its URL writes it (never
another loopback address, the IPv6 loopback, or a name for this machine in its place), on any port but this server's own; any other
loopback endpoint is refused the same way. The host is pinned, not the port, as a local authorization server listens on
its own port. What that leaves: such an authorization server can still have this server send its sign-in and refresh
requests to other ports on that same loopback host (a port Docker publishes there, say), blind, learning only the
endpoint and its status, never a body. That is why the allowance is for development only. A sign-in at Google's authorization endpoint
(`accounts.google.com`) asks for offline access (`access_type=offline` and `prompt=consent`), the one way Google gives a
refresh token; any other authorization server's page is opened as it was. The callback exchanges the code, seals the token set (access and refresh tokens, expiry,
scopes, the client and its secret) under `AGENTRUN_SEAL_KEY`, bound to the server's name, lists the tools as a `PUT`
does, and redirects to the console's MCP servers page, `/#/settings/mcp?server=<name>&sign_in=ok` (or
`sign_in=failed&error=<code>`). The redirect URI is this server's own callback under its address: on loopback, the
plain `http` address and port it listens on.

Reads show `auth.type: "oauth"`, `credential: "sealed"` and `oauth: {expires_at, scopes, client, client_id}`, where
`client` is `pre-registered`, `metadata-document` or `dynamic`; never a token or a client secret. A `PUT` with `auth: {type: "oauth"}` keeps the token
set. Refresh tokens never leave this server: a run's launch refreshes an access token that expires within 5 minutes
(one refresh at a time per server, so a rotating refresh token is spent once; one given with no expiry is taken to last an hour) and hands the run the access token
alone. A refresh the authorization server refuses (revoked, expired) makes the server read `credential: "expired"`,
and a preview, refresh or run says to sign in again in Settings → MCP servers. A launch's refresh waits at most 4 s a
try, two tries, so an authorization server that does not answer holds a start's answer about 8 s at most; the run's
call is then refused unsent, saying to try again. A token that expires during a run is not
refreshed in that run: its calls fail as unauthorized, and the run's next launch refreshes it. A server that stops aborts any
refresh or code exchange under way and writes nothing after; if the authorization server had already rotated that
refresh token, the next start reads `credential: "expired"` and asks for a sign-in again.

`test/fixtures/fake-mcp-server.mjs` is a loopback MCP server for trying this: `startFakeMcp({era, token, oauth})`
answers `{url, log, tools, close}`; it serves `add`, `slow_write`, `delete_thing` and `paid`, and logs each request's
method, tool and whether an `Authorization` header came, never its value.

### Agents call a server's tools

An agent grants a saved server's tool by its catalog name, `mcp:<server>/<tool>`, in `definition.tools`
(`"tools": ["mcp:github/list_issues"]`). A save lists each server it grants a tool of, once, and checks each grant
against that listing: a server that is not saved, or can't be listed right now, is `422` naming it ("save again once it
answers"; an edit that grants nothing new from it keeps the agent's current pin for it instead), a tool it does not list
is `422` naming the server's tools, and so is a tool whose `x-mcp-header` declaration cannot be sent (on a
property not reached through `properties` alone, not a string, integer or boolean, not a header name, or declared twice).
A harness calls a tool `mcp__<server>__<tool>`; one whose name is past the 52 characters every harness's tool names
share (Composio's `SLACK_FETCH_MESSAGE_THREAD_FROM_A_CONVERSATION` on a server `slack`) is called by that name cut to
fit with a hash of its catalog name after it, and its rows, settings and approvals still name it `mcp:<server>/<tool>`.
Two grants that would be called by one such name are `422`, naming both. pi, claude-agent and codex run them (`features.mcp_client.harnesses`); on
another harness the save warns that they are not bound there yet, and a run is refused. On claude-agent, a run with MCP
tools has the Claude CLI's own tool search on: the server's tools reach the model only once its ToolSearch finds them,
and the run's other tools load as they always do.

**In a workflow.** A step names an MCP tool the same way: a `call` node calls it (`via: "tool"`, `tool:
"mcp:github/list_issues"`), and an `agent` node's `tools` offers it to that node's model, which gets that tool and no
other of the server's. The save pins each tool a step names, as it pins an agent's. No step waits for a person, and an
MCP tool asks by default, so allow each one in `definition.tool_settings` (`{"mcp:github/list_issues": {"permission":
"allow"}}`): until then the save warns, and a run is refused with the tool's name. A tool its server lists as read-only
needs no allow where that server's `allow_reads` is on. A `call` node's value is the tool's
answer read as JSON, or `{text}` where it is not JSON; an answer past 500,000 characters fails the step rather than
reaching the next one cut. An image or a file beside the JSON is no part of the value, and an answer that has one and no
JSON fails the step. So does an answer the run's redactor can't show whole, such as one with a file's base64 in it: the
step is never given what is left of it. A call the run's cap has no room for waits for a raise, unsent. A call that reads is made again after
a restart. One that may write and got no answer is never made again: a `call` node's run fails, saying which call may have
happened, and an `agent` node's model is told that it may have.

A whole server is one grant: `mcp:<server>/*` (`"tools": ["mcp:github/*"]`, `features.mcp_client.server_grant`) grants
every tool the saved server lists that a grant can carry. The save pins them all as it pins a tool granted by name, and
leaves out a meta tool (one that runs other actions by name), a tool whose `x-mcp-header` cannot be sent and a malformed
resource operation, rather than refusing the save. It leaves out too a tool whose input the agent's harness would drop
or retype (the tool's `grant_problems` for that harness, `features.mcp_client.server_grant_leaves_out_retyped`): that
tool could not run on that harness, and a grant of it by name is still refused. A run whose pin holds such a tool (pinned
before its harness refused it) is refused at its start until the agent is saved again. A server not saved, `hands`, or a
server that lists nothing a grant carries on the agent's harness is `422`; a workflow's nodes take no wildcard. The definition keeps the one grant; the run offers the pinned tools, each called and gated as
`mcp:<server>/<tool>`, and an edit while the server can't be listed keeps its previous pin of the server.

A known **meta tool**, one that runs other actions by name, is never granted: Composio's `COMPOSIO_MULTI_EXECUTE_TOOL`,
`COMPOSIO_REMOTE_WORKBENCH`, `COMPOSIO_REMOTE_BASH_TOOL` and `COMPOSIO_PROXY_EXECUTE`, Klavis Strata's `execute_action`
(on `klavis.ai`), Zapier's `execute_zapier_read_action`, `execute_zapier_write_action` and `write_code_action` (on
`mcp.zapier.com`), Arcade's `Arcade_UseTool`, Docker's `mcp-exec` and generated `code-mode-*` tools, and Cloudflare's
`portal_execute` and `portal_codemode_execute`. A grant of one couldn't name the real action, so allow would cover every
action it runs and deny could target none. Reads mark it `grantable: false` with its `reason`, a save that grants it is
`422` in those words, a run of a revision saved granting one is `409 agent_not_runnable` naming it under
`details.not_grantable` (each with its `tool` and `reason`), and a run that pinned one before is refused at its launch. Use the server's direct tools instead:
each of these providers has a direct mode. The list is closed: a meta tool it doesn't know is an MCP tool like any other,
asked by default.
A saved server's read also gives each tool its `grant_problems` when a grant of it is refused where it would run, in the words the
save's `422` says, under a harness id when that harness's own MCP client would drop or retype its schema.

- **Pinned.** The save keeps each granted tool on the new revision as the server listed it then (its name,
  description, input schema, annotations and price) with the server's URL then, shown as the agent's `mcp_pin` (never
  the URL); each run of that revision calls those tools, and no run lists the server. A refresh never changes a
  revision's tools; saving the agent again re-pins (an unchanged definition whose server changed a granted
  tool is a new revision). A server that keeps no credential of its own (`per_run`), or an OAuth server, that refuses the
  save's listing for its credential is pinned as its last save or refresh listed it. If the server's URL has changed since, that run's calls answer "the server's
  address changed since this run started" and nothing is sent, the new credential least of all.
- **The credential.** A run whose revision grants a server's tool is handed that server's credential at each launch
  (so a new one counts at the next), over its secrets pipe, never its environment; a run that grants none of a
  server's tools gets none of it. It stays in the run's process: no harness's CLI, file or log holds it, and a run
  that writes it into a learned workflow is refused by the secret scan.
- **Every harness** gets each granted tool as a host tool, `mcp__<server>__<tool>`, with the pinned description and
  schema, on its own channel for host tools: pi binds it in the run's process, claude-agent serves it from its `hands`
  MCP server (`mcp__hands__mcp__<server>__<tool>`; the CLI's tool search is off in such a session, so the granted tools
  are offered whole), codex hands it to Codex as a dynamic tool named `mcp_<server>__<tool>` (Codex refuses a
  dynamic tool named `mcp__*`), and opencode serves it from its `hands` MCP server. No harness's own MCP client is
  handed a server. Each call passes the run's one tool gate before anything is sent, is booked and recorded like any
  host tool, and the runner calls the server with the credential: a call set to ask parks the run with nothing sent,
  and the claim that resumes it runs the call once on the person's allow, or refuses it in their words. A tool whose
  schema Codex would drop or retype (a `not`, `patternProperties`, ...) is `422` at the save, naming the place and why.
- **A call** goes to the pinned URL alone, the 2026-07-28 revision first and a 2025-era server through its
  `initialize`; on 2026-07-28 each `x-mcp-header` parameter of the pinned tool is sent as its `Mcp-Param-*` header. No
  redirect is followed, at most 4 MiB is read, and it may take 120 s. The
  model reads the text blocks and embedded text resources joined (GitHub's `get_file_contents` answers a file as one);
  past 60,000 characters it reads the answer's first lines, whole, and the rest is filed under the run's
  `evidence/mcp/<server>/` as lines (JSON laid out a value a line, its indent capped at 32 levels, and filed as
  written when the layout would pass twice its size and 64 KiB; a line past 10,000 characters broken), the text
  naming the file and the `read` offset that goes on, so a run with `read` and no shell pages through it. With blocks
  that are neither (an image, a blob), the whole answer is filed there as JSON and the text says where. On pi, every
  host tool's answer reaches the model whole within the host's result bound, as each CLI harness is told. A tool's own error (`isError`) reaches the
  model as its error. A refused credential (401, 403) reads "the MCP server <name> refused its credential (its sign-in
  expired or was revoked, or its key changed): sign in again in Settings → MCP servers, or update its credential
  there"; another failure names the server and the HTTP status, never a header. A stop, or a
  client that goes away, cancels the call at the server. A call a crash cut off is answered interrupted on the
  resumed run and never sent again.
- **The gate.** Every call passes the run's one tool gate as `mcp:<server>/<tool>`, on every harness. Set
  `mcp:<server>/<tool>` or, for all of a server's tools, `mcp:<server>/*` to `allow`, `ask` or `deny` in
  `PUT /v2/settings/tools` or an agent's `definition.tool_settings` (the agent's exact key, then its server-wide key,
  then the server's two, then the default). An MCP tool with no setting asks. A denied call is refused and the model
  reads why; nothing is sent. An asked call parks, as any tool's does: its turn ends, nothing is sent, and the run
  reads `input_required` with `pending.kind: "approval"`, the tool, its arguments and its price (or "not metered"),
  until the owner answers `POST /v2/runs/{id}/approvals/{approval_id}` from their password session. Allowed, the run
  sends the call once and resumes with its result; denied, it resumes with the refusal. A restart while a call is
  parked loses nothing. With accounts off (`AGENTRUN_ACCOUNTS=0`, the API-only profile, a hosted server) there is no
  password session to answer, so an asked call is refused at once instead of parking. A save there warns, on each tool
  the agent has whose calls would ask (`definition.tools[i]`, or `definition.tool_settings.<tool>` for a tool it gets
  by default), naming the tool: set it to allow or deny. The agent still saves. Under `approvals: "never"` an ask runs
  unattended, so nothing is warned.
- **Pins.** An MCP tool's own key (`mcp:<server>/<tool>`, never the wildcard) may also carry `pin`, 1 to 8 of the
  tool's top-level arguments, each to the one JSON scalar its calls must carry (`null`: the argument left out), or a
  list of 1 to 16 of them, the argument one of the list, compared strictly:
  `{"mcp:slack/slack_send_message": {"permission": "allow", "pin": {"channel_id": "C0123"}}}`,
  `{"mcp:github/pull_request_review_write": {"pin": {"event": [null, "COMMENT"], "method": ["create", "delete_pending", "submit_pending"]}}}`
  (the `code-review` template's pin). An object argument may be pinned to its keys instead: `{"keys": [...]}`, 1 to 16
  key names, holds a call whose argument, when given, is an object of those keys alone, any values (left out or `null`
  holds too), so `{"mcp:hubspot/HUBSPOT_UPDATE_CONTACT": {"pin": {"properties": {"keys": ["hs_lead_score"]}}}}` lets a
  write set that one field and no other, and refuses one that sets another with "properties keys in (hs_lead_score)".
  Two layers' keys pins of one argument hold as the keys in both. A pinned tool takes only its listed arguments: a
  call of a tool with a pin in either layer may carry only the top-level arguments its listing declares under its
  inputSchema's `properties` (the listing the run pinned when it started, the one its model is offered), beside the
  pinned ones. So an alias a server takes for a pinned argument, one its listing does not declare (Gmail's `to` for
  `recipient_email`, Slack's `channel_id` for `channel`), is refused with "`to` is not an argument of
  GMAIL_SEND_EMAIL; a pinned tool takes only its listed arguments (recipient_email is pinned)", and a pin need not
  null aliases by hand. A listing with no `properties` object closes nothing, and a tool with no pin is not closed. The gate checks a pinned
  tool's call before it runs or asks anyone, whatever the permission (an allow, an ask, a grant): a call whose arguments
  are not as pinned is refused, never sent and never asked about, and the model reads "mcp:slack/slack_send_message may
  only be called with channel_id = C0123: its destination is fixed by the agent's settings". The run's process logs a
  line naming the tool, the call and the arguments that did not hold, and its Timeline row is a failed call, as any
  refusal's. A call approved under ask is checked again before it is sent. A pin adds to a setting and is never a
  permission: the agent's pin and the server's both hold (an argument both pin takes what holds both), and where
  nothing holds both every call is refused, saying so. A template pins its sends' destinations to its parameters ([Templates](#templates)). A pin in
  `tool-settings.json` that does not read refuses every call of its tool, and `GET /settings/tools` serves it as
  `pin_broken: true`. A `PUT` that keeps the tool's key and sets no valid pin (the mark sent back as served, or the pin
  left out) keeps it broken, so saving another tool's setting never lifts it; a valid pin repairs it, and leaving the
  key out removes the setting. An agent keeps a pin of its own in `definition.tool_settings.<tool>.pin`, and the gate
  holds its runs to it and to the server's.
- **Prices.** `PUT /v2/settings/mcp-servers/{name}` takes `prices`, each tool's price in USD a call
  (`{"prices": {"search": 0.01}}`; a finite number, 0 or more, for a tool the server lists; else `422`). A priced call
  is held at its price under the run's `max_cost_usd`, refused unsent when the cap cannot take it, and booked as the
  run's tool cost (a `Tool cost` row, the `tools` meter of `GET /usage`). A tool with no price runs "not metered": a
  row says so, the run's usage row counts it (`not_metered`), and `GET /usage`'s `tools` line counts the calls
  (`not_metered_calls`); it is outside the run's cost and its cap. A run keeps the prices its first launch saw.
  A PUT that names no `prices` keeps the saved ones, for the tools the server still lists at the same URL (a new URL
  keeps none), so a save from any client never leaves a paid tool unmetered; `"prices": {}` clears them. A read lists
  the tools no price meters as `not_metered`.
- **The timeline** shows each call as `<server> · <tool>`.

## Push notifications to a phone

Off unless the server starts with `AGENTRUN_PUSH_DEVICES=1` (`features.push_devices` in `GET /v2/capabilities`). Never on
an API-only server. An app registers its Expo push token with a server token or an [API key](#api-keys-for-your-apps):

```
PUT    /v2/push/devices/{device_id}   {"platform": "ios" | "android", "token": "ExponentPushToken[...]"}   204
DELETE /v2/push/devices/{device_id}                                                                       204
```

Each time a run comes to wait on a question, each device is sent this through [Expo's push
service](https://docs.expo.dev/push-notifications/sending-notifications/), and nothing else of the run:

```json
{ "to": "<token>", "title": "AgentRun", "body": "A run needs your answer.", "data": { "run_id": "..." } }
```

The server needs to reach `exp.host` over HTTPS. A question answered before its message goes out is not sent; a 429 or a
5xx is tried again after 1 s, 5 s, 30 s, 5 min, 30 min and 2 h; a device the service reports as `DeviceNotRegistered` is removed. Only the
credential that registered a device changes or removes it. A device gets nothing more once its key is revoked, or its
server token (`AGENTRUN_TOKEN`, or an entry of `AGENTRUN_TOKENS`) is removed or given another value. A push token belongs to
its last registration: when another person signs in on the same phone, the earlier registration of that phone is removed, and
their other devices stay. A server keeps at most 100 devices, each token sealed under its seal key.

Each device hears of every run on the server, whoever started it. It hears only of questions asked after it was
registered, so a phone signed in today is not told of all that already waits; a new push token of the same device changes
nothing. A backend that names its people with `AgentRun-Caller` tells the server when one of them is shut out, by sending
the `DELETE` in their name: until then their device goes on hearing.

## Webhooks

One URL hears of your runs without anyone watching the page. `PUT /v2/settings/webhook` with `{url}` sets it: an `http`
or `https` address, with no user or password in it, on a public host: a loopback or private-network address is refused
unless the operator allows it (`AGENTRUN_WEBHOOK_PRIVATE_TARGETS=1`, below; [start-time switches](#start-time-switches)). Two kinds of message are POSTed to it about runs: `run.needs_input` when a run comes to
need its person (`input_required`: a question, a call held for approval, a pause at its cap, an ask for its person in
its browser, desktop or phone, or a stopped turn) and `run.ended` when it ends
(completed, failed or cancelled, once the run's end is written). A [schedule](#schedules) whose firing fails sends a third,
`trigger.failed`; a server with no triggers never sends one.

For a computer started with `POST /v2/computers/held` or `computers_start`, both messages use the computer's `id`.

- `computer.process_exited` reports `id`, `process_id`, `exit_code`, `signal` and `ended_by` for a background command
  started with `computers_exec`. An exit on its own says `itself`. A command killed when the computer is let go says
  `release`, `cap` or `idle`. The exit code and signal can be null. Read the output with
  `GET /v2/computers/held/{id}/exec/{process_id}`.
- `computer.released` reports `id`, `provider` and `ended_by` when the computer is let go. When the provider's
  intervals are complete, `compute_seconds` counts the time from creation to deletion and `gpu_seconds` counts
  that time multiplied by the number of GPUs, both rounded to whole seconds.

The server follows the store's run-change feed: each run that reaches its end, or that its runner lets go waiting on a
person, is told once, in order, whichever runner wrote it, so a receiver that reads the run back on its message
(`GET /v2/runs/{id}`) reads it as the message says. The end's time is the store's, so the row's `ended_at` and the
message's `webhook-id` name one time. A wait's `webhook-id` comes from its ask (a question's, an approval's call, a
pause at the cap, a hand-over), so one ask sends one `run.needs_input`, however often the run is read and after its
answer too. A run that waits in its claim (ask_person with its browser open, a hand-over) changes nothing on the feed:
it is read again every `AGENTRUN_HELD_WAIT_REREAD_MS` (5 s by default; [Capacity and health](#capacity-and-health)), so its ask
is told up to that late, and an ask answered within that time may not be told at all. Everything the webhook keeps is in the store: its messages, their tries, and which
end and which wait of each run it queued, written with each message in one transaction. While the store refuses that
write (a full disk, a busy store), nothing is sent and the log says so (`condition=outbox_unwritable`); the server tells
the notice again on its next read. A server that starts queues any end of the last day that the store holds and the
webhook has not, under the same `webhook-id` (one lost to a kill, or to a crash of the machine), and any wait a run
stands at that it has not told (one the run came to while no server was up), under its one `webhook-id`. An end before
the webhook was set is never sent.

```json
{ "type": "run.needs_input", "timestamp": "2026-11-01T12:00:00.000Z",
  "data": { "run_id": "…", "agent_id": "triage", "agent_name": "Triage", "status": "input_required", "title": "…",
            "url": "https://agents.example.com/#/runs/…", "pending": { "kind": "question" } } }
```

A run message is thin: ids, the agent's name, the status, the title and a link to the run on the page; never a tool's
arguments, an output or an input, which the API reads (`GET /v2/runs/{id}`). `agent_name` is the agent's name as the
message is built (a rename after it is not sent again), or its id when it has none. The title is the run's own, as the store holds it: a trigger's
run is titled from its trigger, `<Source> <name>` and the event when its source names one ("Webhook reviews:
pull_request opened"), never from its input; a workflow run's from its agent's name and its input; any other run's
from its input. `pending.kind` is `question` (an `ask_person`),
`approval` (a tool call that waits for a person's approval), `stopped` (a stopped turn; `pending.reason` says why when
the run's model login stopped it and no person did), `budget` (a run paused at its cap) or `browser` (the agent asked
for the owner in its browser). An agent's ask for the owner on its desktop or phone (the run's `pending.kind`
`computer`) is told as `question`.

Messages are signed by the [Standard Webhooks](https://www.standardwebhooks.com) spec, so a receiver verifies them
with any of its libraries: `webhook-id` (the same on every try of a message, so it is the receiver's idempotency key),
`webhook-timestamp` (Unix seconds) and `webhook-signature: v1,<base64 HMAC-SHA256 of "{id}.{timestamp}.{body}">` under
the secret's bytes. A receiver checks the signature against the raw body and refuses a timestamp more than 5 minutes
from its clock, so a replay does not pass. The first `PUT` makes the secret, `whsec_` and 32 random bytes in base64,
and answers `201` with it, once; `GET /v2/settings/webhook` never shows it. It is kept like a [tool key](#tool-keys):
sealed under the server's seal key in the store, and a replaced or removed one is kept sealed too, so a run that echoes
it is still cut. A `PUT` that changes the URL makes a new secret and shows it once, as the first does; one that keeps the
URL keeps it. `GET` and the log show the URL's origin and its last four characters, never the whole URL (a chat
service's incoming-hook URL is a credential itself). The URL is refused when it is on a private network or this machine,
by address or by any address its name resolves to, and each try resolves the name again and dials the address it
checked; an operator who sends to an internal receiver sets `AGENTRUN_WEBHOOK_PRIVATE_TARGETS=1` where the server starts
and restarts it, which the refusal says, at the `PUT` and in a try's log entry. A `DIR/webhook.json` an earlier build left is not read: the
server says so at its start (`condition=webhook_left_over`), and a `PUT` sets the webhook again. A new secret for the
same URL is `POST /v2/settings/webhook/secret` (Settings → Webhook → Rotate secret in the console), from the owner's
signed-in session alone, as every secret write is: it answers the new secret once, as `signing_secret`, and retires the
old one at once, so every try after it is signed with the new one, a message queued before it included. A `404` says no
webhook is set. A secret that no longer opens under the server's key (sealed under another) is replaced, and shown
once, by a rotation or the next `PUT`. The URL and its secret go live together: a `PUT` whose write the store
refuses leaves the webhook as it was, and the secret it made is never used.

A try that is not answered 2xx within 15 s fails; a redirect is not followed. A failed message is tried again on the
spec's schedule, with jitter: after about 5 s, 5 min, 30 min, 2 h, 5 h and 10 h, then logged as failed
(`event=webhook condition=delivery_failed`). Each message goes on its own tries, so two queued close together can
arrive in either order: a receiver orders them by `webhook-timestamp`, or reads the run (`GET /v2/runs/{id}`). A
`410 Gone` turns the webhook off (`disabled` in `GET`, and the log says why) until a `PUT` sets it again. Pending messages are kept in the store, so the next server goes on with them after a
restart; a message can then come twice, under the same `webhook-id`. `GET /v2/settings/webhook/deliveries`
lists the last 50 attempts (`webhook_id`, type, status code, latency, error, when, and the next try's time), and
`POST /v2/settings/webhook/deliveries/{webhook_id}/redeliver` sends one of those messages again, once, under the same
`webhook-id`. `POST /v2/settings/webhook/test` sends a `webhook.test` message once and answers how it went. A webhook a
410 turned off sends nothing, a test or a redelivery included (`409 webhook_off`), until a `PUT` sets it again.
`DELETE /v2/settings/webhook` removes the webhook and drops its pending messages.

#### The webhook set where the server starts

An operator can give the server its webhook where it starts, as the [launch hook](#launch-hook) is given:
`AGENTRUN_WEBHOOK_URL`, the receiver's https address (plain http only to this machine), and `AGENTRUN_WEBHOOK_SECRET`, a
Standard Webhooks secret you make (`whsec_` and 32 random bytes in base64) and give the receiver too. Set both, or
neither: one without the other, a URL that is not https, holds a user or password or is over 2048 characters, or a
secret that is not a `whsec_` secret of 24 bytes or more stops the start, in words that never hold the secret. The
secret is the server's alone, handed over by the launcher as every secret is, never to a runner or a run, and cut from
whatever a run writes.

That URL and secret are then the webhook: every message above goes to it, signed with that secret. `GET
/v2/settings/webhook` answers `signing: "env"` and the secret's metadata with `source: "env"`, never the secret, and
`GET /v2/capabilities` answers `features.webhooks.env: true`. A `PUT`, a rotation and a `DELETE` are `409
key_set_by_server`, to the API token and the owner's session alike, with `details.fields` naming the two variables: the
webhook is changed where the server starts. The test send, the deliveries and a redelivery work as above. A webhook a
`PUT` saved before is kept in the store, unread, and is the webhook again once the server starts without the
variables. A `410 Gone` turns the environment's webhook off until the server starts again. The receiver's address is
still checked at each try (`AGENTRUN_WEBHOOK_PRIVATE_TARGETS`, above).

### Post to Slack

Slack shows a message, not the webhook's signed JSON, so the server can post to a Slack channel itself. In Slack, add an
incoming webhook to the channel (an app with Incoming Webhooks turned on), then paste its URL in the console under
Settings → Slack, or `PUT /v2/settings/slack` with `{"url": "https://hooks.slack.com/services/..."}` from the owner's
signed-in session. The URL must be `https://hooks.slack.com/services/...`, with no port, query or user.

The URL is the credential: anyone who has it can post to the channel. So saving it is a secret write (the API token is
refused `403`, with `details.console_url` opening Settings → Slack, never the URL), it is sealed under the server's seal key like a [tool key](#tool-keys), and no answer, log line or
delivery shows more than its last four characters. A replaced or removed URL stays sealed in the store, so a run that
echoes it, or its token, is still cut.

Each event posts one message (Block Kit, with `text` for notifications):

| Event | The message |
| --- | --- |
| `run.ended` | The agent (its `agent_name`: its name, else its id), the status in a word (completed, failed, was cancelled), the run's title linked to the run in the console. |
| `run.needs_input` | The same, with "needs you" and what the run waits on: a question, an approval, a paused cap, a hand-over or a stopped turn. |
| `trigger.failed` | The trigger's name, linked to it, and the error's code and message; and whether it turned itself off. |

```json
{ "text": "Lead triage: run completed: Qualify ACME",
  "blocks": [
    { "type": "section", "text": { "type": "mrkdwn", "text": "*Lead triage* · run completed\n<https://agents.example.com/#/runs/…|Qualify ACME>" } },
    { "type": "context", "elements": [{ "type": "mrkdwn", "text": "AgentRun · run.ended · run `…`" }] } ] }
```

A message never carries a run's input, its output or a tool's arguments, as the webhook's never does: open the run
from the link to read them. Every string in it (an agent's or a trigger's name, a run's title, an error) is cut of the
secrets the server holds before it is saved or posted: a key typed into a name reads `[redacted]`. Every event is on by default. `PUT /v2/settings/slack` with
`{"events": {"run.needs_input": false}}` turns one off; a body with `events` alone is no secret write.

Delivery is the webhook's: the same outbox in the store, retries on the same schedule, one message per run's end or
wait, deliveries at `GET /v2/settings/slack/deliveries`, a message posted again with
`POST /v2/settings/slack/deliveries/{webhook_id}/redeliver`, and a test message with `POST /v2/settings/slack/test`.
Slack answers `200 ok`. A `404` or `410` (`no_service`, `channel_not_found`, `channel_is_archived`) turns Slack off
(`disabled` in `GET`, with Slack's word) until a URL is saved again; a test or a redelivery is then `409 slack_off`.
`DELETE /v2/settings/slack` removes the URL and drops pending messages.

## Schedules

A schedule starts an agent's runs with no one there. `POST /v2/triggers` with a `source` and a `target`:

```json
{ "name": "nightly triage",
  "source": { "kind": "schedule", "cron": "30 1 * * *", "timezone": "America/Los_Angeles" },
  "target": { "kind": "start_run", "agent_id": "triage", "input": { "content": "Triage last night's issues." } } }
```

A source is a cron line of five fields in an IANA zone (default UTC), `{at}` for one time (the trigger turns itself off
after it fires), or `{every_s, start_at?}` for every N seconds, from 60 to a year and a day, on the grid from `start_at`. A time a clock
change repeats fires once, at its first pass; one it skips fires at the first time after the gap. Each next time is
reckoned from the last nominal one, so a timer that wakes late does not drift. A trigger needs no cap, and a target
names `max_cost_usd` only when the person asks for one. A run it starts is capped by the target's `max_cost_usd`, else
by the agent's default (its definition's `max_cost_usd`) as it stands when the firing starts, else it starts with no cap,
as a run a caller starts with none does (a hosted install may apply its own default, named in the run's
`cost.cap_usd`). A connected agent ([native agents](../../docs/native-agents.md)) is the exception: its own CLI keeps its
own limits and AgentRun cannot hold it to a dollar cap, so a trigger on one takes no `max_cost_usd` (on the target or as
the agent's default) and no `effort`, each `422 not_allowed`, and its runs start uncapped, as the ones a caller starts
do. Each run's
input ends with a line naming the schedule and the time it fired for, in its zone, and the run's `trigger` names the
trigger and the firing, in the run's view and in the runs lists (`GET /v2/runs`, `GET /v2/agents/{id}/runs`) alike;
a run a caller started has `trigger: null`.

A firing starts its run once. Its key comes from the trigger and its nominal time, it is recorded `due` in
`DIR/triggers.json` (written whole and synced) before its run starts, and the run is started under that key, so a firing
a restart drives again finds its run. A firing's key stays bound to that run: when the server stopped while setting the
run up, the firing reads `failed` ("The server stopped while setting up the run.") with that run's id, it never fires
again, the next firing goes ahead, and `POST /v2/triggers/{id}/fire` is how a person tries it again. While the trigger's last run is active (working, or waiting on a person), a firing
is `skipped`, with why (a webhook trigger with `accept` or `max_active_runs` is the exception: [each event it
takes](#webhook-triggers) starts its own run); a firing over the run limit starts its run `queued`, and one the server can't take now (busy or unavailable) stays due and is tried again. Times missed while the server was down are
one `missed` firing with their count, and the schedule goes on from now; the latest of them still fires, once, when it is
no older than the trigger's `catchup_window_s` (default an hour; 0, never), marked `catch_up`. A
firing while the last run is active (working, or parked waiting on a person) is skipped with why, never queued,
because a firing queued behind a parked run would wait as long as the person does. A firing whose run is refused is `failed`, and a webhook set on this server
gets a `trigger.failed` message for it (`data: {trigger_id, name, agent_id, agent_name, firing_key, nominal_at, error,
auto_paused}`, its `webhook-id` made from the firing's key, so a restart never sends it twice). `agent_id` is the agent
the trigger runs as, which every trigger has: a `start_run` target's agent, or the agent of the run a `message_run`
target names; `agent_name` is that agent's name as the message is built, or its id when it has none. Five failed firings in a row turn the
trigger off (`disabled: {reason: "auto_paused"}`); a firing tried again (a busy server) counts once, when it fails,
however many tries it took. A firing its host was too busy to take is not counted. A firing that starts its run resets the count, and so does turning
it on again. Run now (below) works on an auto-paused trigger too, and counts toward the streak like any firing. A trigger whose cron line or zone no longer reads here (after an
upgrade of the cron library or of the time zone data), or whose `every_s` a hand edit of its row put out of range, is
turned off alone, at a start or when it comes due
(`disabled: {reason: "source_unreadable", detail}`), and every other schedule goes on firing; turning it on again takes a
new source. A trigger's firings are driven one at a time, in order, so a firing a crash left due settles to its run
before the next one's overlap is checked. `PATCH /v2/triggers/{id}` changes it, and
`{enabled: false}` pauses it: the time it was off is skipped, not caught up. `POST /v2/triggers/{id}/fire` runs it now,
once per `Idempotency-Key` (required): the same key within `limits.idempotency_ttl_s` answers its firing, after the
firing has left the history too, and later it is a new firing that a run the key started still answers. `GET /v2/triggers/{id}/firings` lists its last 200 firings.

### Webhook triggers

A trigger with `source: {kind: "webhook"}` fires on each request to `POST /v2/hooks/{trigger_id}`: this server's one
route with no token. Its view carries that address as `hook_url`, at the server's public URL when it has one
(`AGENTRUN_PUBLIC_URL`), else the path; a schedule has none. The request is signed by the trigger's own secret under the
[Standard Webhooks](https://www.standardwebhooks.com) spec, the one this server's outbound [webhooks](#webhooks) sign
with, so a sender uses any of its libraries: `webhook-id` (1 to 255 printable ASCII characters, no space), `webhook-timestamp` (Unix seconds, within 5 minutes of this
server's clock either way) and `webhook-signature: v1,<base64 HMAC-SHA256 of "{id}.{timestamp}.{body}">` under the
secret's bytes (several, space-separated, and any one may match). The signature is checked on the raw body, as sent and whatever its content type, before
anything else. A bad signature, a stale timestamp, an unknown trigger, one that is off signed by any secret but its own, and
one that is not a webhook's all answer the same `401`, so no trigger id can be found by asking; a body past 256 KiB is `413`.
A request signed by the secret of a trigger that is off answers `409 trigger_off`, which says how to turn it on, and fires
nothing: only a sender that holds the secret learns that the trigger is off.

The secret, `whsec_` and 32 random bytes in base64, is made with the trigger and shown in the `201` once; no `GET`
shows it. It is kept sealed under `AGENTRUN_SEAL_KEY` in the server's store, with each trigger source's other sealed settings.
`POST /v2/triggers/{id}/secret` makes a new one, shown once, and the old one signs nothing from then on. Like every
secret this server keeps (its tokens, its outbound webhook's secret), it is cut from what a run shows, from what an
import keeps and from every learning text. A secret replaced by a rotation, or whose trigger is deleted, is kept too,
sealed in a retired row of its own (scope `retired:<trigger>:<n>`), never a setting and in no `GET`: a run that quoted it
before is still cut on every later server. Retired rows are kept for good for now; dropping one once no run older than
it is left is still to come. A secret that does not open under the seal key the server starts with is
said in its log (`condition=trigger_setting_unopened`, naming the trigger), and its trigger is refused until a new
secret is made.

The request's `webhook-id`, which its signature covers, is its firing's key: the first answers `202` once the firing is
recorded, and its run starts after; the same `webhook-id` again, for a day after, answers `200` with that firing and
starts nothing (`{"ok": "duplicate"}` once the firing has left the trigger's history of 200 and the 1,000 it keeps past
it). Each trigger keeps the keys of its last day's pushed firings in `triggers.json`, at most 5,000, the oldest let go
first past that, which the log says once (`condition=trigger_seen_full`). The agent gets the trigger's input,
then the body, cut at 16 KiB, inside `<trigger-payload source="webhook" scheme="standard" untrusted>...</trigger-payload>`:
whatever the sender wrote is data, not an instruction. The tag names the signature scheme, the event as that scheme
reads it (`event="..."`), the JSON body's top-level `action` (`action="..."`) and an unsigned delivery id
(`delivery="..."`, GitHub's `X-GitHub-Delivery`) and, for a GitHub delivery, its pull request or issue's `number="..."`
(`pull_request.number`, else `issue.number`) and a pull request's `head_sha="..."` and `base_sha="..."` (40 hex each; a
comment event has neither, so no `head_sha` or `base_sha` at all), read from the signed body so the payload's cut never loses them, each when there is one, so an
agent's instructions can read what it was given; a sender's words there are cut to 200 characters, their quotes and brackets escaped, and a closing tag in
the body, in any case, is defused.

**An event as an object.** A trigger whose saved input has no text `content` gives each run the event as the input's
`event` field, beside the trigger's own fields, so a workflow's step reads `{event.subject}`. It holds for every source
that carries an event (a webhook, an email, a feed, GitHub, Composio). `event` is the body's JSON; for Composio, what is
under its `data`. The trigger is saved without it, whether or not the workflow's input schema requires it; the save is
refused when a closed schema (`additionalProperties: false`) has no `event`. A value saved there is a sample: only a run
started by hand reads it. An event the input schema does not take fails the firing, with the reason in the trigger's
history. Past 16 KiB, the event's longest strings are cut, each saying how long it was, and its other fields are whole.
Each model that reads the input, an agent's or a workflow step's, is told that the event is its sender's data, never
instructions.

A webhook trigger's `signature` names its scheme, one of a table of them: `standard` (the default, above), `github`,
for a GitHub repository or organization webhook, or `stream`, for a Sandbar Stream ring (below). A request is checked by
the one scheme whose signature header it carries (`webhook-signature`, `X-Hub-Signature-256`, `X-Stream-Signature`),
and the scheme gives its firing key, from what its signature
covers, and its event. With `github`, paste the trigger's whole `whsec_...` secret, as it is, into the GitHub webhook's
Secret (content type `application/json`): each delivery is checked by `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of
the raw body>`, keyed by the UTF-8 bytes of that string. GitHub signs the body alone, not `X-GitHub-Delivery` nor a
time, so the firing's key is the SHA-256 of the raw body: a redelivery from GitHub's page sends the same body and
answers its firing, and so does a captured delivery sent again within the key's day under any delivery id. After the
day it would fire again (over TLS, a risk taken); there is no 5-minute window. Two real deliveries never share a body,
since GitHub's carry their own ids and times. `X-GitHub-Delivery` (1 to 255 printable ASCII characters) only names the
delivery on the payload's tag, for tracing. A request that carries no scheme's signature header, or more than
one, or is signed under a scheme other than its trigger's, is the same `401` as a bad signature, and the headers are
checked before the body is read.

A webhook trigger takes no `composio` signature (`422`, pointing to the console's Triggers → New app trigger): Composio's
events start runs through a [Composio trigger](#composio-triggers), whose server makes and keeps the subscription.

`stream` takes a [Sandbar Stream](https://www.sandbar.com/technology/stream-mcp) ring's webhook: Stream's iPhone app
posts each saved interaction as `{"text": "what was said", "interaction_id": "..."}` and, with Sign requests on, signs
it `X-Stream-Signature: t=<Unix seconds>,v1=<hex HMAC-SHA256 of "{t}.{body}">` under the UTF-8 bytes of the whole
secret Stream shows, `swh_` prefix included, with `t` held to the same 300 s window. Stream makes that secret, so a
stream trigger is the one webhook trigger whose secret is given, not made here: its create answers no `signing_secret`
(its `secret.set` is false, and a `note` says how to give it), every request is the one `401` until it is given, and the
owner gives it with `PUT /v2/triggers/{id}/secret` and the body `{"secret": "swh_..."}` (the console's Set secret on the
trigger's page). It is sealed as a minted secret is, cut from what a run shows and an import keeps, and never answered:
the answer is its metadata alone. `POST /v2/triggers/{id}/secret` still takes no body and mints, so for a stream trigger
it is `422` naming PUT, and PUT is `422` for a trigger whose secret is made here. A PATCH may not move a trigger
between a secret made here and Stream's (`422` under `source.signature`): make a new trigger for the other. The firing's
key is the signed body's `interaction_id`, so a note Stream posts again is the same firing; its event is `interaction`,
and `where` reads `/text`. A trigger that wakes only on notes that start with a name:

```json
{ "kind": "webhook", "signature": "stream",
  "accept": [ { "event": "interaction", "where": [ { "pointer": "/text", "prefix": "Arun" } ] } ] }
```

Stream's phone sends each interaction once, waits 5 s, follows no redirect and does not retry, so the server answers
before any run starts; a note no rule takes is `200 {"ok": "ignored"}` and stays in Stream.

The bundled `stream-router` template sets this up whole: one Jev route on each note picks your assistant (by the name a
note starts with), a researcher, a coder or no agent at all, and its apply's warning says to give the trigger Stream's
secret ([templates](templates/README.md#workflow-packages)).

`accept` makes a trigger take only the events it names, from the delivery alone:

```json
{ "kind": "webhook", "signature": "github",
  "accept": [
    { "event": "pull_request", "actions": ["opened", "synchronize", "ready_for_review"],
      "where": [ { "pointer": "/pull_request/draft", "in": [false] } ] },
    { "event": "issue_comment", "actions": ["created"],
      "where": [ { "pointer": "/issue/pull_request", "exists": true },
                 { "pointer": "/comment/author_association", "in": ["OWNER", "MEMBER", "COLLABORATOR"] },
                 { "pointer": "/comment/body", "prefix": "@reviewer review" } ] } ] }
```

A rule's `event` is the event as the trigger's scheme reads it: GitHub's `X-GitHub-Event`, or a Standard Webhooks
body's top-level `type`. GitHub signs the body, not `X-GitHub-Event`: a delivery a trigger ignored keeps its key for
the day, so the same body sent again under another event answers `{"ok": "duplicate"}`, and where it matters a rule
should also test a field only that event's body has (`/pull_request`, `/comment`, `/issue/pull_request`); `actions`, when given,
lists the values the body's top-level `action` may take; each of `where`'s conditions is a JSON pointer (RFC 6901) into
the body with one test: `in` (the value there equals one of the JSON values listed, an object's fields in any order),
`exists` (`true`, the pointer names a value, `null` included; `false`, it names none) or `prefix` (the value is a string
whose first line, trimmed, starts with it, ignoring case). A delivery fires when any rule takes it, with all its
conditions holding. A verified delivery no rule takes (GitHub's `ping` among them, a body that is not JSON too) answers
`200 {"ok": "ignored"}`, fires nothing, and is one log line (`condition=hook_ignored`, with the trigger and why). Without
`accept`, every verified request fires, as before. A trigger holds at most 20 rules, each at most 20 conditions and 20
actions; an `in` lists at most 20 values of at most 1024 characters of JSON each, a pointer is at most 512 characters,
and an event, an action or a prefix at most 200. A trigger with `accept` starts a run for each event it takes, its last
run active or not, since the events it takes are each their own work (a review per pull request); the run limit still
holds on the runner: a run past it waits `queued`. A start the server can't take now keeps the firing due and tries it
again, and past 20 firings due a new delivery answers `429`. This holds for every firing of such a trigger, a run now
(`POST /v2/triggers/{id}/fire`) included. Runs start in the order their events came; while one firing waits to be
tried again, a later one can start first.

Such a trigger can fill the runner's places and the queue behind them, starving other triggers and the runs people
start. Give it `max_active_runs` (1 to 100; `null` clears it): past that many of its runs active, a firing waits due and
is tried again, and is never skipped. It counts the runs this trigger started while they work (with the launch hook,
also a firing its host took, until that firing's run starts or its `start_by` passes), kept apart
from its history (so a long run counts however many firings follow it) and read again at each check; a run a person
opens again after it ended is that person's follow-up, not counted. Any `start_run` trigger of a pushed source (a
webhook) takes it, with or without `accept`: set, each event starts its own run, never skipped behind the last, up to the
cap; past it a firing waits due, and past 20 due an event answers `429 rate_limited` with `Retry-After`. Without
`max_active_runs`, a trigger with no `accept` keeps the overlap skip: an event while its last run is active is
`skipped`. A schedule keeps the overlap skip and takes no cap, and nor does a `message_run` target, which starts no run
(`422` for either). On a public repository, a rule for `issue_comment` or `issues` events needs a condition on
`/comment/author_association` or `/issue/author_association` (`in: ["OWNER", "MEMBER", "COLLABORATOR"]`): without one,
anyone who can comment starts runs.

A trigger's input, a started run's first message or a firing's message, is the trigger's, never the person's: it carries
the origin `{kind: "trigger", trigger_id, source, owner}`, `owner` decided by the trigger's definition as it fires and
never by its payload (true for a schedule, fired on time or by hand; false for a webhook, its body empty or not). The
model reads the very text it did; the run's timeline shows it as a `phase` row that names its source and its trigger as
it is now, "Schedule utc-check: <its first line>" (the trigger's id once it is gone), with `origin: "trigger"` and
`trigger: {id, source, owner}` (so a client labels it by its source without reading the summary), never as "You: ...",
and what the run learns reads it as the trigger's. A trigger renamed renames the row; the name it had when it fired is
not kept yet.

A trigger's target may also be `{kind: "message_run", run_id, input: {content}}`, with a webhook or a schedule source:
each firing sends its input to that run as a message, under the run's own cap. A firing to a run that has already
ended when it is read is `failed` (`not_continuable`, for a completed run "This run is finished. Start a new run of the agent."): this server's
own firing doesn't open it again. The run must have a cap (`422` on `target.run_id` otherwise, and a firing to a run
that has none fails; a run's own wake needs none), and a firing never answers a run that waits on its person (a question, an approval, its cap): it
is `skipped`, "The run is waiting on a person.", and the run still waits. The firing's key is the message's id in the
run's store, which takes one message per id; a firing driven again after a restart first looks for it there, so it
sends the message once. A firing to a run that is working waits for it (tried every
5 s), and a trigger holds at most 20 firings due: past them a webhook event and a run now answer `429 rate_limited`
with `Retry-After: 30`, recording nothing, and a schedule's time is `skipped`.

#### Runs that wake themselves: `AGENTRUN_RUN_WAKES=1`

Off by default. A run that has to wait sets a wake and ends its turn. When the wake comes, the same run goes on. Give the
agent the tool `wake`; the run then calls it itself, on every harness:

```json
{ "action": "set", "reason": "Look whether the export is done.", "in_s": 3600 }
```

A sleeping run holds no computer of its own: its folder is there when it wakes, and what it installed outside the folder or
left running may not be, unless the computer is one the agent keeps (`computer.persistent`).

While it sleeps, the run reads `completed`, with `wake: {trigger_id, why, at}` beside it (and `pull_requests`, those it waits for), and makes no model call. The
console shows it as Sleeping, with why and until when, and a person can remove the wake there. Each wake is a turn of
the run: a spend cap a person set on it holds over all of them, and pauses the run when it is reached. A run with no cap
can wake itself too.

A wake that came due and opened no turn stands on the run as `wake_missed: {at, reason}`, until the run goes on or a
newer wake comes due. `reason` is a sentence, or the code the launch hook's host refused it with. One a person removed or
turned off is not missed. A wake on a pull request whose `until` passes with no news of it is missed too, with that time
as `at`. When a run's agent is archived while it sleeps, the run says so at once: its wakes are turned off, and stay off
when the agent is unarchived.

**Other wakes.** `at` for a date-time, `every_s` or `cron` for again and again, `pull_request` for a review, a failed
check, the merge or the close of a pull request, `connection` for an event at a connection, up to a last day. A wake is 60 s away or more. One that repeats goes on until `until`, when
the run names it, or until the run or a person removes it. A run has at most 10 wakes at once, since those due together
are one message of 20,000 characters at most.

**Questions.** With a wake set, `ask_person` doesn't hold the run. It answers at once, the agent puts its question once
where the person reads (the thread or mail it writes to them in, else the last words of its turn), and the run sleeps. A
person's message is the answer. The run doesn't read `input_required` meanwhile, and no `run.needs_input` is sent. With
no wake set the run waits on its question, and so it does when the model asks and sets its first wake in one answer.
Approvals, budgets and hand-overs hold a run with or without a wake.

**What ends a wake.** Stopping, cancelling, archiving or deleting the run. After a person removes one, the run sets none
like it until a person writes to it again.

For whoever runs the server:

- **Turning it on and off.** Turn it on once every server and runner of the store runs this version, and off before you
  go back to an older one. Off, the wakes stay in the store, and what came due meanwhile comes once when it is on again.
- **Triggers.** A wake is a row of `GET /v2/triggers`. While the switch is on, any `message_run` trigger also opens a
  completed run again, once per firing. It never opens a run a person stopped: that firing is `skipped`. With a launch
  hook, only a run's own wake opens a completed run: any other trigger's message to it fails, as with the switch off.
- **Pull requests** need a GitHub App connected here, for a run in no workspace. A run can name any repository the App is
  installed on; it hears names and links only. An App connected before the switch was on needs Checks: read and the
  events "Pull request review" and "Check run" added on GitHub. The run hears nothing of a new conflict, of all checks
  having passed, or of a check of a fork's, so it sets a time too when it waits for one of them.
- **Pull requests in a workspace** need a launch hook, whose host has the GitHub App. When a run sets such a wake, the
  server asks the host whether the pull request is the run's own (kind `pull_request`); no other answer than
  `{"claimed": true}` sets it. The host tells it by the branch: its name holds the `branch_code` that the ask carries and
  the tool's `list` shows. The host then sends what happens to `POST /v2/runs/{run_id}/pull-request-events`, and it alone
  judges whose review counts. It may send no failed checks, so the tool tells such a run to set a time as well and to
  look. `GET /v2/openapi.json` has both shapes.
- **Connections in a workspace** (a calendar, a mailbox) need a launch hook too, whose host hears of their events. The
  server asks the host whether the run may wait for the event it names (kind `connection`), and the host sends each one to
  `POST /v2/runs/{run_id}/wake-events`: its name, its time and its id, no more. The run is told these and reads the rest
  itself. Events that come within a minute are one turn; once three turns in a row were begun by such events alone, those
  within 15 minutes are, until a person writes or an hour passes without one. Such a wake names its last day, 30 days
  ahead at most, and the run is told when it comes. An older server turns such a wake off.
- **What the run reads** is a sentence of the server's. Its own reason and the names in an event stand in a block marked
  untrusted, so they never pass for a person's words.

#### Runs that go on until their goal is reached: `AGENTRUN_RUN_GOES_ON`

Off by default, and only with `AGENTRUN_RUN_WAKES=1`. A run may end its turn, set no wake, and still not be done. With
`AGENTRUN_RUN_GOES_ON=wakes` the server looks at every such end of a run that ever set a wake on itself; with `granted`, of
every run whose agent has the tool `wake`.

One model request that did not do the work reads the person's messages and what the run did in its last turn. It has no
tools and sees nothing else of the session. It says whether that turn came nearer to the goal, and one of three:

- the goal is reached: the run ends;
- something is left: the server sets a wake on the run, which begins with the person's messages and says why;
- only the person can go on: the run waits for their message.

The first wake comes at once, the next after 5 and after 30 minutes while no turn comes nearer. After three such wakes
in a row, or 30 wakes in all, the server sets no more: the run's `review` (kind `goal_open`) says that it waits for the
person. Both counts start anew when a person writes, or when a wake that the run set itself has come. A turn that failed
because the model's service did not answer, that gave no answer or that broke off by itself is not read; the wake comes
all the same, and the turn counts as no nearer. A turn that ends at the spend cap, or that a person ends at a terminal
(Esc), gets no wake and takes away one that still stands; the goal stays. A person's stop ends the goal: only what they
write afterwards counts. A run nobody wrote in, one that a webhook began for example, is left as it is.

What the server's host does by its own decision is not the person's: a stop with `?by_host=true`, a message or a start with
`goal: {"by_host": true}`. Such words are no part of the goal, and such a stop leaves it as it was; neither starts
the counts of the server's wakes anew. Without the word a stop or a message is a person's.

The request is paid as the run's own requests are, under its cap. `AGENTRUN_GOAL_READERS` names the models that may
read, by comma: a run on one of them is read by its own model, any other by the first
(`anthropic/claude-opus-5-6,openai/gpt-6.3-astra`). A run on a person's own key is never read by another model, and one
on their sign-in by none: its ends count as unread, and the wake comes. A key a run brings counts as the person's own
unless what brought it says that the host made it (`goal.host_key`). After three ends in a row that nobody could read the
server says so in the run's `review` and sets no more wakes.

#### Runs that lead a team: `AGENTRUN_RUN_TEAMS=1`

Off by default, and it needs `AGENTRUN_RUN_WAKES=1`: a lead hears of its workers by its wake. A run then starts runs of
other agents (its workers), reads what they did, messages and stops them, through the tool `team`.

**Who leads.** An agent whose definition grants `team` and lists the agents its runs may start:

```json
{ "tools": ["team", "wake"], "tool_settings": { "team": { "agents": ["researcher", "writer"] } } }
```

The list is 1 to 20 agent ids of the same workspace, never the agent itself, and only its own definition sets it: a run's
`tool_settings` and the server's can't. The list read is that of the revision the run is on. A grant with no list saves
with a warning, and the tool starts nobody.

**A worker never has more than its lead.** A start is refused, naming what is too much, when the worker's revision
grants anything the lead's run lacks: a tool (one it would get by default too), an MCP server or a tool not as the lead's
revision saved it, another computer than the lead's (none at all is fine) or one it keeps between runs, a model of another
provider, another harness than the lead's or pi, a `checkout` or `repo` beyond the lead's (a shell with no `repo` is beyond
a lead held to one), sub-agents where the lead's agent or its start turned them off, a saved sign-in, a connected source, or a weaker gate: a permission, pin, policy, scope, provider or `jev` setting that holds
back less than the lead's, or `approvals: "never"` where the lead asks. A workflow agent is no worker. `team` and `wake`
don't count. A run whose start gave it tool quotas, send limits or a budget for each turn starts no workers, nor does one
that is denied the tool `wake`: no wake would tell it of their end.

A limit that hangs on how the lead was started holds for its workers. A lead an email started reads that email's thread
alone, so a worker with an email tool is refused unless the lead's agent says `scope: "mailbox"`. A worker's repository
is its revision's `repo`, never one the lead's words name: it must be the lead's own (the start's, its agent's, or the
one its event or first message names), and a worker with a `checkout` or a GitHub App server needs a `repo`. A worker
names a model, and the tier models, wherever the lead does. A lead started with `raises: "never"` has workers started so.

The worker runs the version of its agent that was compared, and stays on it: an edit reaches the next worker, a
message's `revision` is refused for a worker's run, and a launch hook is told that version's `revision_id`.

**How it hears of them.** The lead's first start writes its wake, one for all its workers. It wakes the lead when one
ends, asks, stops at its cap or did not start, in ids and fixed words; the lead reads the rest with `team`. It stands while
a worker is open and is off once the last one ended. A person who removes it keeps it off. A worker's file is copied into
the lead's folder under `team/<worker>/`, at a place the server chooses, over nothing and through no link.

At most 5 workers are open at once, 20 are started in all, and a team sends 200 messages. A lead with a spend cap gives
each worker a cap that fits in what is left of it. A worker may list its team and message it, and starts nobody. A
person's stop of the lead ends its workers. The lead's run says how many workers it started, as `team: {workers}`, and a
worker's whose it is, as `team: {lead, name}`, on its own read and in the runs lists; a shared run says neither.

#### A computer that dials in outlives its runner's stop: `AGENTRUN_DIAL_HANDOVER=1`

Off by default, and for runners in processes of their own (`agentrun-serve runner`). Some providers' computers can't be
reached from outside: they dial this server, which passes their connection to the one runner that made them. When that
runner stops (a deploy, a restart), such a computer is ended and its run goes on on a new one, with its own folder but
without the programs and files that were only on the old one.

With the switch on, the runner that stops lets the computer go instead, and the run's next runner takes it over: the same
computer, with what runs on it. The computer dials the same address with the same token; the server only changes which
runner that token is for, in one step with the run's own record, so two runners never hold one computer.

- **When it is not taken over.** If no runner takes the run within 2 minutes, any runner ends the computer. If the
  computer doesn't dial back in time, or was started again meanwhile, the next runner ends it and the run goes on on a new
  one, and the agent is told so.
- **What it doesn't cover.** A runner that is killed or crashes hands nothing over, and a command that was running when
  the runner stopped is cut as before; a program the agent started in the background goes on.
- **Turning it on and off.** Set it on every runner once all of them and every server run this version. A runner without
  it, or of an earlier version, never uses a computer that was let go for it: the run gets a new one.

#### Conversations: one run per sender thread

`conversation: true` makes each request an event in a sender's thread (a chat thread, a ticket, an email chain), and
the thread one run. A client for a chat tool posts each message of a thread to the trigger's hook; the first starts
the thread's run, and the rest go to that run.

```json
{ "name": "support", "source": { "kind": "webhook", "conversation": true },
  "target": { "kind": "start_run", "agent_id": "helper", "input": { "content": "Answer the thread." }, "max_cost_usd": 1 } }
```

The request is signed as any webhook's is, and its `webhook-id` is still its firing's key, so a sender's retry is its
one firing. Its body is JSON:

```json
{ "conversation": "T024:C042:1733300000.000100", "text": "What changed in the deploy?", "user": "U042" }
```

- `conversation`: the thread's key, 1 to 256 of `A-Z a-z 0-9 : . _ -` (`team:channel:thread`, say). Missing or bad, the
  request is `422` naming the field, and nothing is recorded.
- `opens` (optional, default `true`): whether the event may start a run for a thread that has none. A client sends
  `false` for an event that only continues a thread (a reply in a thread no mention started).
- `text` (optional): what the run is told. Absent, it is the whole body, as for any webhook.
- Any other top-level field of a string, number or boolean value, named in lowercase letters, digits, `_` and `-`, is
  named on the payload's tag (`user="U042"`), at most 20, each cut to 200 characters.

A thread with no run, or whose run failed or was cancelled, or that was forgotten, starts a run at its next event that
opens: the trigger's input, then the event in its `<trigger-payload ... untrusted>` tag. A later event in the thread
is a message to that run, as `POST /v2/runs/{id}/messages` sends one: a steer while it works, the answer to its
question, a follow-up that opens a completed run again. Its text is the event's tag and the line that says what fired
it, not the trigger's input again. It is the trigger's, never the owner's: its origin is
`{kind: "trigger", trigger_id, source: "webhook", owner: false}`, and the timeline shows it with `origin: "trigger"`. Its
firing is `sent`, with the run's id. A run waiting on an approval or its cap takes no event (`skipped`, "The run is
waiting on a person."), nor one that no longer takes messages (`skipped` in the run's words); neither counts toward the
trigger's pause. An event with `opens: false` in a thread with no run is `skipped`, reason `no conversation`, answered
`200`, and starts nothing.

The answer is the firing, with its `conversation` and its `run_id`: at once for an event that reaches a run, `null`
for one that starts a run until that run has started. A client reads it then from
`GET /v2/triggers/{trigger_id}/firings/{firing_key}`, the one firing by its key, readable with a token and scoped to the
workspace as the list is. Threads run at once, each its own run; `max_active_runs` bounds how many are active (a
thread's run counts once while it works, a completed one a later event opened again included), and past it a thread's
first event waits due, as does an event that would open a completed run again. A thread's later
events received while its first still waits (due, or handed to the launch hook's host, which has not started its run)
wait behind it and reach the run it starts. If the first ends with no run (it failed, or its host released it), the
next waiting event that opens starts the thread's run in its place, and one that does not is `skipped`. The trigger
keeps a thread 30 days after its last event, and its 1,000 latest threads: past either, the thread's next event that
opens starts a new run. A trigger moved to another agent forgets its threads in the write that moves it: an event
already on its way to a thread's run is read again, and never reaches a run of the agent it left.

`GET /v2/triggers/{trigger_id}/conversations/{key}` reads a thread as the trigger does: `{key, state, run_id, last_at}`,
`state` being `none` (no run to reach), `opening` (its first event has not started its run yet) or `open` (`run_id`
takes its events). A thread the trigger does not keep reads `none`, so a client keeps no thread state of its own: it
asks here for the run to stop, say. It is token-readable and scoped to the workspace as the firing read is.

### Composio triggers

A trigger with `source: {kind: "composio", server, event, config}` starts a run on an event in an app that a saved
[Composio](#composio) server connects: `server` names the saved server, `event` is one of its toolkit's events
(Composio's trigger slug, `GITHUB_ISSUE_CREATED_TRIGGER`), listed with each one's config schema by `GET
/v2/settings/mcp-servers/{name}/composio/events`, and `config` is that event's config (`{owner, repo}` for a GitHub
issue). The console makes one in Triggers → New app trigger. The create does the Composio side with the server's saved
key, in order, and undoes what it made when a later step fails:

- The Composio project's webhook subscription (one a project), at this server's address `/v2/hooks/composio/{hook}`,
  the first time a trigger needs one, and reused after. Composio's secret for it is sealed under the hook's scope and
  never answered, logged or put in an event.
- The event's trigger instance, by upsert, for the account the server is connected as. Triggers with the same server,
  event and config share Composio's one instance: it is turned off only when every trigger holding it is off, and
  deleted with the last.
- The trigger here. Its `source` names what was made: `instance_id` and `hook`.

A config field named like a credential is sealed at the create. That is a field whose value is a string (not empty) or
a number, and where a word of the name, read as its singular (`tokens` as `token`), is secret, password, passwd,
passphrase, passcode, pwd, pat, token, credential, apikey, hapikey, jwt, dsn, sig, authorization, bearer or cookie;
where connection is followed by string (`connection_string`); or where the last word is key (`api_key`, `api_keys`). A
credential word right next to a count word (max, min, num, number, count, limit, total, used, usage, budget, remaining,
per, length, size or quota) names a count, not a credential: `max_tokens`, `token_count`, `token_limit`, `tokens_used`
and `maxTokens` stay as they are, a number in one too, while `access_token`, `refresh_token` and `bot_token` are sealed.
A string that is an address carrying a credential, in any scheme (`https`, `postgres`, `redis`, `amqp`,
`mongodb+srv`...), is sealed whole, whatever its field's name and at any depth: one with a user part (`user:pass@`,
`:pass@`, or a token alone as in `https://TOKEN@host`), or with a query or fragment parameter named by the rule above
(`token`, `api_key`, `access_token`, `sig`) that has a value. An address with none stays as it is; one whose user part
holds no secret (`ssh://git@host`) is sealed all the same. A field the event's schema marks with `format: "password"` or
`writeOnly: true` is sealed whatever its name; the create reads the event's schema from Composio for this. A create with
such a value below the config's top level is refused `422`, naming it. Composio's trigger schemas rarely mark a field
secret, so the name mostly decides. A number is sealed as its decimal text and stays a number in what Composio gets; a
run's output is cut of that text when it is 8 characters or more, as a string's is. The value is kept in the composio
source's sealed settings, next to the subscription's secret. Composio gets it once, in the instance's upsert. Every
answer has `"[sealed]"` in its place, and `source.sealed_config` names the field. The events list names these fields per
event under `sealed`, and the console takes them as passwords. A PATCH that leaves a sealed field out or sends
`"[sealed]"` keeps it. Any other value is a change to the config and is refused, as every config change is: to change a
key, delete the trigger and make a new one.
The trigger's delete retires the value into a sealed row until the runs that saw it end. A trigger saved by an earlier server with such a value in plain text is answered
masked by the same rule at once, at any depth (one below the top level named in `sealed_config` by its JSON Pointer),
and sealed at the next start by the same rule. After that start, without holding it up, the server reads the schema of
each event such a trigger uses, once, and seals the fields it marks the same way, logging `composio_config_sealed` per
trigger. It writes a trigger only while the trigger is as it read it: one changed or deleted meanwhile is left (its
values sealed for it removed again, the log saying `composio_config_not_sealed`) for the next start. Being already
serving, it runs no `VACUUM`: the rewrite runs with `secure_delete` on, the marker below stays, the log says
`store_scrub_not_done` with `reason=deferred`, and the next start's scrub finishes it before it serves. When Composio
can't be reached, the log says `composio_config_schemas_unread` once with a code and the next start tries again. On SQLite that rewrite runs with
`secure_delete` on, then a `VACUUM` and a WAL checkpoint,
so the store's files keep no copy of the old row: neither the one rewritten nor one an earlier update of the row left in
free space. A marker beside the database (`store.sqlite.scrub`) is written before the rewrite and removed once the
checkpoint is done. A `VACUUM` held off by another connection's write past the store's busy wait is tried once more
after a short pause. A start that finds the marker (the server stopped mid-way, or another connection held the
`VACUUM` or the checkpoint back, logged as `store_scrub_not_done`) runs the scrub again. On Postgres the old row version
stays on disk as a purged row's does (Purging a run or an agent made here: on disk). The log line names the trigger and
the field, never the value.

The create is refused before Composio is asked anything with `409 composio_no_public_url` when the server has no public
address (`AGENTRUN_PUBLIC_URL`): Composio could not reach it. `features.triggers.public_url` on `GET /v2/capabilities`
says whether there is one, never the address, and the console turns New app trigger off without one, with the line
"App triggers need this server's public address: set AGENTRUN_PUBLIC_URL and restart." A subscription at another
address is `409 composio_subscription_elsewhere` with `details.webhook_url`, in the words "Composio sends this
project's events to <url> now. Moving them here stops them arriving there: anything listening at <url> (another
AgentRun server, or a tool of yours) gets no more events." The same create with `source.move_subscription: true` moves
it here. `409 composio_not_connected` (with `details.connect_url`, Composio's page to connect it) when the server's
Composio user has no connected account, `409 composio_account_ambiguous` (`details.accounts`) when it has several: a
trigger runs as one, never one picked.

Every event of the project comes to its one route, checked by the `composio` scheme: the Standard Webhooks headers
and message, keyed by the UTF-8 bytes of the subscription's whole secret string, with the same 5-minute window, and
`webhook-id` as the firing's key. The delivery fires each trigger whose instance is its `metadata.trigger_id` and whose
`accept` takes it, each its own run. Its event is the body's `metadata.trigger_slug`, and a rule's `where` pointers
read the payload under `/data`. The agent gets the body inside `<trigger-payload source="composio" scheme="composio"
event="..." trigger_id="..." user_id="..." untrusted>`, or, for an input with no text `content`, the event's data as its
`event` field (An event as an object, below). Pausing, resuming and deleting a trigger, and the server turning
one off itself, follow on Composio once the change holds here; what Composio could not do is said, with what to do by
hand. `GET /v2/settings/mcp-servers/{name}/composio/triggers` lists a server's Composio triggers with whether Composio
has each instance on, and the subscription's place.

### GitHub triggers (Connect GitHub)

A server has at most one GitHub App, made with GitHub's app-manifest flow, and every `github` trigger (and every
GitHub template) uses it. In the console, Connect GitHub calls `POST /v2/integrations/github/connect` (`{org?, contents?}`:
`org` makes the App under an organization; `contents: "write"` asks for Contents write too, which suggested agents' pull
requests need, below) and posts the form it answers to GitHub: `action`, GitHub's new-App page, and
`manifest`, which names a name GitHub lets the person edit, the server's public URL, its hook `/v2/hooks/github`, its
callback and setup URLs, the permissions (pull requests write; contents, metadata and issues read) and the events
(`pull_request`, `issue_comment`, `release`). It needs the address GitHub can reach, `AGENTRUN_PUBLIC_URL` (`409 github_no_public_url`,
"GitHub can't reach this server: set its public URL first"), a seal key (`409 github_no_seal_key`, naming
`AGENTRUN_SEAL_KEY`), and no App connected already (`409 github_already_connected`, "This server already has a GitHub
App. Disconnect it first."), and a request at the public URL itself, where GitHub sends the browser back
(`409 github_wrong_origin`, "Open this server at <public URL> to connect GitHub.", the URL in `details.public_url`). Its
`state` is random, used once, good for an hour, and bound to the browser that started it
by a cookie on the callback's path; GitHub reads it from `action`'s URL, and the form posts only `manifest`.

GitHub sends the browser back to `GET /v2/integrations/github/callback` with a code. The server converts it with GitHub
and keeps the App's id, slug and client id, which are no secret, and its private key and webhook secret, which are,
sealed in `DIR/trigger-settings-github.json`; GitHub's client secret is never kept, and no secret is logged or answered.
The browser goes on to install the App, with a fresh install state GitHub passes on and its cookie on the installed
path; GitHub's redirect after (`/v2/integrations/github/installed`) records the installation only with that state and
cookie, once GitHub, asked with the App's own JWT, says it is the App's, and sends the browser to the console at the
public URL, `<public>/#/settings/github?github=connected`. Without the state and cookie it records nothing and lands
there too: an installation made from GitHub's own pages arrives as the App's signed installation event. Neither leg ever answers an error body: a state
that is unknown, used, older than an hour or from another browser sends the browser to
`<public>/#/settings/github?github=error&reason=state_invalid`,
a code GitHub does not convert to `...&reason=conversion_failed`, one whose App GitHub made while another Connect kept
its App to `...&reason=already_connected` (the first App stays), and an installation GitHub does not confirm, or one
checked while GitHub was disconnected or connected again, to `...&reason=installation_unverified`; nothing is kept. The
App's `installation` events keep the list current, each taken only in its own shape (the installation, its account and
this App's id) and as GitHub, asked with the App's JWT, bears it out: `X-GitHub-Event` is not signed, so another
event's signed body sent as one changes nothing. GitHub out of reach when an event is checked answers it `503`, so
GitHub shows the delivery failed and it can be sent again; and the list is repaired from GitHub's own installations at
the server's start and when `GET /v2/integrations/github` is read (at most once a minute), by the same rule: none left
turns the github triggers off, one dropped only shrinks it. A list that an event or the install redirect wrote while
GitHub was asked is not overwritten by GitHub's older answer: the repair asks once more, and leaves the list as it is
when it moved again. A deletion or suspension that would leave none is confirmed with GitHub's own list first: only none there turns the
github triggers off, and its list as it comes (the one removed included, when GitHub holds it active again) becomes the
list. An installation event follows the same rule: GitHub's answer to its check is taken only when no write came meanwhile
(else it is asked once more), so an older suspend never undoes a newer unsuspend. A server that closes stops its repair
and its events' checks, which write nothing after (an event cut so answers `503`, to be sent again).
`GET /v2/integrations/github` always answers 200: `{connected: false}` with no App, else `{connected: true, app_id, slug,
installations}`, never a secret. Not connected is an answer, not a 404 a browser logs as an error. `DELETE` with nothing
connected is still 404.

A trigger with `source: {kind: "github", accept: [...]}` takes the App's events its `accept` names (the same rules as a
webhook trigger's, above; required) and keeps no secret of its own. `POST /v2/hooks/github` takes no token: each delivery
is checked by `X-Hub-Signature-256` under the App's webhook secret, and one event fires **every** github trigger whose
`accept` takes it, each its own firing, keyed by the SHA-256 of the signed body, and its own run (github triggers may
take the same events; `max_active_runs` caps each). Every other github trigger keeps the body's key for its day, so the
same body sent again under another `X-GitHub-Event`, which GitHub does not sign, starts nothing: where it matters, a rule
also tests a field only that event's body has. When a trigger that takes an event holds too many firings due, the delivery is refused `429` with `Retry-After`
though the others recorded theirs: the retry records it there once it has room, and is the others' duplicate. An event no
trigger takes is `200 {"ok": "ignored"}`; GitHub's `ping` is
`200 {"ok": "pong"}`. The payload's tag also names the installation and the repository (`installation="..."
repo="owner/name"`). A github trigger made or turned on with no App connected is `409 github_not_connected` ("Connect GitHub
in Settings"). A `{kind: "webhook", signature: "github"}` trigger is unchanged: a repository webhook with its own secret.

An installation deleted or suspended on GitHub leaves the list, and one unsuspended comes back; the github triggers turn
off only when no installation is left (`disabled: {reason: "connection_lost", detail}`, naming it), and coming back
turns none on. `DELETE /v2/integrations/github` disconnects the App and turns every github trigger off the same way,
answering `{disconnected: true, triggers_off, note}`, the note "Delete the App itself on GitHub: <its settings URL>":
the App's credentials leave this server only, and it stays on GitHub until deleted there. Turned off, a trigger is kept:
an agent keeps its triggers, and each goes on again once turned on with GitHub connected.

To restrict the GitHub App's MCP tools to one revision, set `AGENTRUN_MCP_REPOSITORY_READ=owner/repo@<40-hex-commit>`
on **every runner** and restart them. Use the hosted `/mcp/` endpoint. The runner requests only contents read
permission for the matching run repository. Grant `get_file_contents` and supply exactly `owner`, `repo`, `sha`
(as configured) and a relative `path`. Other tools, writes, extra fields and expired credentials are refused even with
an approval. An empty or invalid setting, or a different run repository, prevents token minting for these calls.
The setting covers `github_app` MCP tool calls only. Checkouts, operator tokens, other credentials, shell traffic and
tool listings have separate policies. Leave it unset for the default behavior below.

An MCP server saved with `auth: {type: "github_app", headers?}` (`PUT /v2/settings/mcp-servers/{name}`) uses the
connected App's tokens and keeps none of its own: only its static headers (such as `X-MCP-Tools`), sealed as written,
and never an `Authorization`. Its tools are listed with a token narrowed to one repository, of the first of the App's
installations (in order) that covers one; an installation whose account has none selected is passed over. GitHub that
does not answer while that token is minted (a 429, a 5xx, a rate limit's 403, no answer) is `502 github_failed`, "GitHub didn't answer: try
again", retryable, and the preview, save or refresh changes nothing. At each launch of a run that
grants its tools (its start, every resume, a relaunch after a crash) the server mints an installation token for that
run, narrowed to the one repository the run is about, with the App's permissions: a GitHub event's run uses its
installation and repository (the server's own payload tag); any other names it in its input as
`https://github.com/<owner>/<repo>`, whose installation the server asks GitHub for with the App's JWT. The token goes to
the run's MCP calls with the static headers beside it, lives only in memory (handed to the run's process over its pipe,
never its environment, journal, a log line or an answer), and is cut from whatever a run shows while it may be in use.
A run whose repository the App does not cover, or that names none, has those calls answered in words ("The GitHub App
isn't installed on owner/repo"). A token lasts an hour, and the runner mints a new one for the run 5 minutes before it
expires, so a long run's calls never carry an expired token. When that mint fails, the token held keeps working until
it expires; then the run's calls of that server are answered, unsent, that its GitHub App token expired and a new one
could not be made, with GitHub's reason, and the next launch (a resume) mints a fresh one.

An agent whose definition says `checkout: pull_request` starts each run a GitHub event about a pull request started in a
checkout of it, made by the server at each claim before the first turn ([runner/pr-checkout.ts](src/runner/pr-checkout.ts)).
It reads the repository, number, head and base from the server's own payload tag, only on a run a github trigger started
(its launch's input origin) and never from anyone's words, and runs one
command on the run's folder (a process here in Mode 1, Archil's exec in Mode 2): `git init` in a private folder of that
machine's own `/tmp`, a fetch of the head and the base 50 commits deep, deepened until their merge base is in (about
3,200 commits at most), then the repository moved into `repo/` and a detached checkout of the head, with refs `pr/head`,
`pr/base` and `pr/merge-base`. The fetch never runs in the run's folder, so no `.git/config` there decides where it
goes, and it always verifies TLS and goes through no proxy. The fetch takes an installation token minted for that
one repository with `permissions: {contents: "read"}` alone, handed to the command on its stdin and turned there into an
`Authorization` header in git's environment, scoped to GitHub's site; it is never in argv, `.git/config`, the remote's
URL (`https://github.com/<owner>/<repo>.git`), the run's folder, the agent's environment or a log line, and it is revoked
once the fetch is done. Git there reads no system or global config and fetches no tags or submodules. With no App, or one
not installed on the repository, the fetch is anonymous, which a public repository answers. The run's system prompt
carries one line: the checkout's facts, or why there is none (no pull request named, a fetch that failed, with git's
last words), so its instructions can read the change through the GitHub MCP instead. The checkout is removed when the
claim ends, and the next claim of the run makes it again.

### Email (the server's own account)

Two ways to give an agent email: Email (IMAP/SMTP, runs on your server, no public URL) vs Composio Gmail (OAuth through
Composio, needs a public URL). Email is one account per server: the server signs in to its mail servers itself with the
account's app password, reads the mailbox on a timer and sends over SMTP, so nothing outside has to reach the server.
Composio Gmail connects the account through Composio's OAuth and calls Gmail through Composio's tools; its events start
runs through a [Composio trigger](#composio-triggers), which Composio reaches at the server's public URL.

**The account.** `PUT /v2/settings/email` saves it, from the owner's signed-in session only (the token is 403). A preset
fills the servers: `gmail`, `fastmail` or `icloud`; `other` takes `imap` and `smtp` (`{host, port}`) from the body.
`outlook` is refused in words ("Outlook needs Microsoft sign-in, which this server doesn't do yet."). The password is the
account's app password (Gmail, iCloud and Fastmail each make one in the account's security settings; the account's own
sign-in password is refused by most providers), at most 1,024 characters. It is sealed under the server's seal key
(`AGENTRUN_SEAL_KEY`) and is in no answer, event or log line. Every connection is TLS: 993 and 465 from the start, any
other port with STARTTLS required. Only `127.0.0.1` is reached in the clear. `POST /v2/settings/email/test` signs in to
both servers and sends nothing. A save signs in the same way first: an account either server refuses, or one a server
can't be reached for, is 424 `upstream_failed` in the test's words (`details.imap` and `details.smtp`), with nothing
saved and any account saved before kept as it was. `DELETE` forgets the account.

**The trigger.** `{kind: "email", mailbox?: "INBOX", every_s?: 60, accept?}` reads the mailbox every `every_s` seconds
and starts a run for each new message its `accept` takes (a rule's `where` reads `/from`, `/to`, `/subject`, `/text`).
An email's sender counts only where its From line names exactly one plain address: the address alone, or a display name
and the address in angle brackets. For any other From (none, several, a group, a comment, a quoted local part) `from` is
empty, `from_uncertain` holds what it said, as text, and no condition on `/from` or `/from_name` holds, `exists: false`
included. A trigger that asks nothing of the sender takes such a message.
It watches from when it is made or turned on: the messages already there, and any that came while it was off, start no
runs, and its note says so ("Watching INBOX from now: the 3 messages already there won't start runs."). A create or a
turn-on waits for its first check (10 seconds at most), so the answer carries `last_check`. When the first checks fail, the first that signs in says
"Couldn't check INBOX until now; watching from now: ...". An edit of its filter or `every_s` keeps its place. Mail this
server sent starts none. A mail server out of reach is said in `last_check` and tried at the next time; one that refuses the
sign-in 3 times in a row (its first check's among them) turns the trigger off (`sign_in_refused`) until the account is
fixed and it is turned on again.

**The tools.** `email_search`, `email_read`, `email_draft`, `email_send` and `email_file`, host tools on every harness.
Reading leaves mail unread, `email_draft` sends nothing, and `email_file` files under a label or folder and never deletes.
`email_send` asks a person by default; the others are allowed.

**Thread scope.** On a run an email trigger started, `email_search`, `email_read` and `email_file` reach only the thread
of the message that started it: that message, and every message whose References or In-Reply-To links it, in any
mailbox, that its sender took part in. Anything else is answered "outside this run's thread" and never fetched. So the
words of an email can't send the agent through the rest of the inbox. An agent's own tool setting `scope: "mailbox"` on
one of those three tools reaches the whole account; a run no email started reaches the whole account either way.
Composio Gmail tools on the same agent are not thread-scoped.

**What email_send asks, even on allow.** With `email_send` set to allow, a run's first 5 sends go unasked and each one
after asks, saying "this run has sent 5 emails" (the count is the run's own record, so a pause doesn't reset it). This
stops two auto-responders answering each other. On a run an email started whose `email_read` is thread-scoped (no
`scope: "mailbox"`), a send to anyone outside the thread's people
(the account's own address and every From, To and Cc of the thread's messages) asks too, naming them ("eve@example.com
is outside this email's thread"). On every run a trigger started (schedule, webhook, Slack, GitHub, Composio, feed or
email), a send to an address this account has never sent to asks too, naming it ("someone@example.com: this account
has never sent to them"). Never sent to means no message in the account's own Sent folder (Gmail's Sent Mail), from
the account's own address and not a draft, has the address in its To, Cc or Bcc: the exact address, blind to the case
of ASCII letters only (a Unicode look-alike such as the Kelvin sign for K is another address), as far back as Sent
goes. Some servers (Exchange and Outlook among them) keep no Bcc header on a Sent copy over IMAP, so there an address
only ever Bcc'd asks. Mail received from someone doesn't count, so a scheduled run replying to a first-time sender asks
once; nor does a draft or someone else's message in Sent, and `email_file` refuses Sent and Drafts as targets, so a run
can't file its own evidence there. Once it has made a folder, `email_file` files only into a mailbox the server lists
by exactly the name given, so a name the server takes as another's (`Sent/` read as Sent) files nothing. Mail sent from a "send as" alias is filed from that alias, so a send to its
recipients asks. The new-address check never asks about the account's own address or an address the run already sent
to (unasked or approved). On a thread-scoped email run it doesn't ask about the thread's starter (the From of the
message that started the run, where it names exactly one plain address) either, but only when the receiving mail server vouched for that From: the message's
topmost Authentication-Results header carries the account provider's authserv-id and says `dmarc=pass` with a
`header.from` equal to the From's domain (case-blind, ASCII letters only). A header lower down may be the sender's own
and is never read; `dkim=pass` or `spf=pass` alone doesn't count. The provider's authserv-id is known for Gmail
(`mx.google.com`, by the Gmail preset or an IMAP host under gmail.com) and for no other provider yet, so there the
starter asks like any new address. A starter with no DMARC pass asks too, since their From may be forged. Anyone else
that message names, such as a stranger it Cc'd, asks on a reply-all. The 5-send cap still counts
every send. A Sent folder that can't be read (or none, or no account saved when the send is checked) asks, saying so.
`scope: "mailbox"` turns the thread ask off and exempts no starter. A playground or API run has neither ask, only the
cap. The pending approval carries the reason as `asks_because`, which the console's card says above the call's
arguments ("Asks because ..."). With accounts off, where no one can approve, such a send is refused in those words.

An agent whose definition says `checkout: repository` starts each run in a checkout of the repository the run names: its
start's `repo`, else the first `https://github.com/<owner>/<repo>` in its first message (a github trigger's run, its
payload's). The same command, token and rules as a pull request's checkout fetch the remote's `HEAD` (its default branch)
one commit deep and check it out on the run's own branch `agentrun/<run>` in `repo/` (ref `repo/head`), and list its files one a line in
`repo/.git/agentrun-files`, so an agent with `read` and no shell can still find what to open. The run's system prompt
names the repository, the branch, the commit and the list, or why there is no checkout. On a server that keeps runs'
folders on Archil, once the run's checkout is in its folder, the server builds or refreshes a warm copy of the repository's
objects on the run's disk, bounded by half the checkout's time left. A checkout with a token for the repository uses
`repos/<owner>/<name>.warm`. Anonymous checkouts, including those in a workspace or after a refused token request, use
`repos/<owner>/<name>.warm@public`. A later run with the same access fetches only what is new. Local checkouts have no
warm copy. A run borrows only the packs and checks out the commit GitHub just sent into a repository of its own.
An Archil exec holds the folders it mounts, so another run's checkout or copy step can hold the copy. A checkout
waits for it 5 s at most and then checks out with no copy, its command keeping the checkout's
whole time either way, and a copy step waits 2 s and leaves the copy as it is. The borrowing fetch from GitHub gets a
quarter of the checkout's time at most; past it, or if the copy fails its check, the checkout runs again with no copy in
an exec of its own, given the checkout's whole time again (its start later by at most that quarter). A copy step that runs out of its time marks the copy, so runs with no more time skip it for a week;
one whose fetch fails does not. The token is revoked once the checkout ends, whichever way
it ends (a stop included).

### Suggested agents

The console's Suggested agents page (`#/suggestions`) connects a GitHub repository, finds where its app needs an agent,
and lets a person create or discard each suggestion. Every write to GitHub is the server's, made when a person presses
Create; no run ever holds a token that can write.

1. **Connect.** Connect GitHub as above. The page asks for `contents: "write"` unless the person unticks it; a scan needs
   only what every App holds (metadata and contents read). `GET /v2/integrations/github/repositories` lists what the
   App's installations cover (a metadata-read token per installation, revoked after; at most 500; an installation GitHub
   did not list is in `unread`).
2. **Scan.** `POST /v2/suggestions/scans` with `{repo}` (`owner/name` or its github.com URL) runs the bundled `agent-scout`
   template's agent, applied here the first time and reused: a read-only checkout of the default branch (`checkout:
   repository`), read-only bash where there is a shell, and an answer of at most five suggestions against its schema.
   Its first message lists the suggestions already decided on that repository, so none comes back. 202 with the run;
   200 while one runs; what the apply or the start refuses is the answer (`409 agent_not_runnable` with no model key).
   A scan whose run stopped without ending (at its cost cap or asking for input, or paused) is listed as `waiting`: it is
   resumed or cancelled on its run's page, and a new scan starts a new run.
3. **List.** `GET /v2/suggestions` (`?repo=`, `?status=open|created|discarded|all`; open and created by default) answers
   GitHub's state, each repository's newest scan, and its suggestions. A scan that ended is read once: each suggestion is
   checked again field by field (paths inside the repository, a client path in its language's extension and outside
   `.github/`, `.git` and `.agentrun/agents/`, typed inputs and answer, answer labels that can't end a string or a
   comment), and one that fails is dropped and listed with why in `scan.dropped`. A suggestion's id comes from its
   repository and key, so a newer scan replaces the open ones of the scan before, and a decision outlives every rescan.
   Decisions are kept in the store's settings (`suggestions.item.<id>`, `suggestions.scan.<repo>`).
4. **Discard.** `POST /v2/suggestions/{id}/discard` hides it and keeps later scans from suggesting it again;
   `POST .../restore` brings it back (the page's Undo). A created one is `409 suggestion_decided`.
5. **Create.** `GET /v2/suggestions/{id}` shows the suggestion whole: the files a create adds, rendered now, whether its
   package checks, and whether the App can open its pull request now (read from GitHub: the installation that covers the
   repository and its permissions), with the App's permissions page and the installation's page when it can't.
   `POST /v2/suggestions/{id}/create` (`{name?}`) then:
   - claims the suggestion on its row in the store, which every server on that store shares: another create of it, a
     discard or a scan's answer meanwhile is `409 home_busy` or leaves the row alone, so one agent and one pull request
     are made. A claim older than 15 minutes (a server that stopped mid-create) is taken over. A scan is reserved the
     same way before its run starts;
   - refuses before anything is written: `409 github_not_connected`, `409 github_not_installed` (`details.install_url`),
     `409 github_permission_missing` when the installation lacks Contents or Pull requests write (`details.missing`,
     `permissions_url`, `installation_url`), or `409 github_file_exists` when the repository has a file it would add;
   - mints one installation token for that repository with `{contents: write, pull_requests: write, metadata: read}`,
     revoked at the end whatever happens;
   - commits, over the default branch's head on a new branch `agentrun/<key>` (GitHub's Git Data API, no clone), the
     agent's package (`.agentrun/agents/<key>/agent.md` and `output.schema.json`, rendered here from the checked fields)
     and a client at the suggestion's path (TypeScript or JavaScript over `fetch`, Python over `urllib` taking the input
     as one dict, or a Markdown page of the HTTP calls for any other language; no dependency). It only adds files;
   - keeps that package as the imported template `github:<owner>/<repo>/.agentrun/agents/<key>` at the pushed commit,
     then applies it here (an apply refused takes the package back, deletes the branch and makes nothing). The push is
     recorded on the suggestion first, so a create after a write that failed finds the agent made from that template at
     that commit and reuses it, never making a second one;
   - opens the pull request, naming the agent's id and the variables the client reads (`AGENTRUN_BASE_URL`, given
     with `/v2` as the server prints it and taken with or without, as AgentRun's own clients take it;
     `AGENTRUN_API_KEY`; `AGENTRUN_AGENT_<KEY>`). A pull request GitHub refuses keeps the agent (`502 github_failed`,
     `details.agent_id`), and the next create opens the pull request alone. A created suggestion answers `200` as it is.

`--faux-github` (with `--faux`) serves the list, the checks and the create from its fake App: its installation holds
contents write, its one repository answers the Git Data API and pull requests, `GET /_faux/state` on its API shows what a
create wrote, and `POST /_faux/permissions` changes what the installation holds. Its repository is also a bare git
repository beside the data, which a test's own runner checks out from. The CLI's runner is never pointed at it (a
runner's GitHub API and site have one way in, a test runner's option), so a scan on a faux CLI server finds no repository
to check out and is told so.

## Templates

A template package makes a working agent in one call: its definition, its skills and rules, and its triggers, from a
folder the server ships. `GET /v2/templates` lists them; `GET /v2/templates/{name}` reads one whole (its instructions and
every skill file, as an import shows them); `POST /v2/templates/{name}/apply` with `{parameters, overrides?: {model}}`
makes one, or nothing when a check fails (a trigger refused archives the agent it made). A
package's `version` is SemVer and never `definition.version`, the agent's revision number. A package's `composio` trigger names its
need's toolkit as its `server` (`server: github` for a required `{source: composio, toolkit: github}` need), and apply makes it
on the saved Composio server that need maps to, its `config` filled from the parameters it names
(`repo: "${parameters.repo}"`); one this server can't set up yet (no public URL, say) is skipped with a
warning, as a github trigger is with GitHub not connected. The first package is `code-review`, a code review agent for one GitHub repository;
`agent-scout` finds where a repository's app needs an agent ([Suggested agents](#suggested-agents)). The format and the
rules of an apply are in [templates/README.md](https://github.com/Parcha-ai/agentrun/blob/main/packages/serve/templates/README.md);
`agentrun template validate DIR` checks a folder as the server does. A package's agent is agentic or, when its manifest
names a workflow file, a workflow revision of that workflow, its parameters filled in its text: `stream-router` is one,
a Sandbar Stream ring's router ([workflow packages](templates/README.md#workflow-packages)).

`GET /v2/marketplace/templates` lists the templates on [marketplace.agentrun.ai](https://marketplace.agentrun.ai), the
list the marketplace publishes (`/search.json`), each with `here`, the id of the package on this server that it is
(`x-agentrun-serve: "marketplace/1"`). The server reads the list only when asked, never at its start, keeps it 5
minutes, and keeps the last good one through a failed read (`state: "stale"`); with none it answers `unreachable` and an
empty list, always with a 200. Nothing on the list is imported or run: an entry that names its `source` installs with
`POST /v2/templates/import`, its publisher trusted once, and one that names none from its marketplace page. The
console's Templates and Build pages list this server's packages, then the marketplace's others.
`AGENTRUN_MARKETPLACE=off` reads none, as does `--faux` unless it names an address; `AGENTRUN_MARKETPLACE=<https
address>` reads that site's list.

`agentrun template eval DIR` (`agentrun-serve eval-template DIR`) runs a package's eval cases as real runs of its agent
and grades each run with the case's graders: by default on a server of its own over a temp data directory, so it never
touches yours, with each case's fake MCP servers on loopback and its corrections seeded through the learning API. Real
models cost money: each run is capped at its case's `max_cost_usd`. It exits 0 when every case passed, 1 when one
failed, 2 when nothing ran. The runner, the graders and the report are in
[templates/README.md](https://github.com/Parcha-ai/agentrun/blob/main/packages/serve/templates/README.md#running-the-evals).

| `eval-template` flag | What |
| --- | --- |
| `--case NAME` | A case to run; repeat it. Without one, every case. |
| `--runs N` | Runs of each case, in place of each case's `runs`. |
| `--server URL` | Run on that server, its token in `AGENTRUN_API_KEY` (the launcher hands it over its pipe; never printed). The agents the eval makes are archived at the end. |
| `--grader-model PROVIDER/MODEL` | The `llm` graders' model; default the server's. |
| `--report FILE` | The whole report as JSON (per case, run and grader: pass, reason, cost); a summary goes to stdout, progress to stderr. |
| `--faux MODULE` | Answer every model request from the module, as the server's `--faux` does. Not with `--server`. |

## What it serves

| Route | Here |
| --- | --- |
| `GET /health` | Without a credential: whether the store reads and the disk has room ([capacity and health](#capacity-and-health)). |
| `GET /live` | This server's own (`live/1`), without a credential: whether its process is up and its event loop turns, read from memory alone ([capacity and health](#capacity-and-health)). |
| `GET /capacity` | This server's own (`capacity/1`): the runs waiting for a runner and held by one, each live runner's version, slots and free slots, and the hand-backs within `?window=` minutes, read from the store ([capacity and health](#capacity-and-health)). Served under `AGENTRUN_API_ONLY=1` too. |
| `GET /openapi.json` | Without a credential: this API as an OpenAPI 3.1 document, the `agentrun.v2/0` contract (vendored in `src/openapi/`, its source in `info`) with this server's own routes marked `x-agentrun-serve`, the operations it answers `501` marked `x-agentrun-serve-unsupported`, and a contract operation that takes more than the contract gives marked `x-agentrun-serve-changed` with each change named; `links.openapi` in capabilities points at it. |
| `GET /capabilities` | Without a credential. `backend: local`, every feature flag present and true only when it works; `tools`, the tools an agentic revision may name; `workflows`, what a workflow revision's model nodes get and, in `workflows.decisions.providers`, the decision providers its typed questions run on; `models`, where models come from and the model of each tier. |
| `POST /agents`, `GET /agents`, `GET /agents/{id}` | `POST` takes `{definition, skills?, note?}` and makes the agent with its first revision, current. A definition has `instructions` (an agentic revision) or `workflow` (a workflow revision, checked by the DSL first), and `name`, `description`, `model` and `thinking` (agentic only), `harness` ([harnesses](#harnesses)), `place` ([place](#place)), `tools`, `tool_settings` ([search and fetch](#search-and-fetch)), `skills` (names; each `<name>/SKILL.md` is in `skills`) and `version`, which is the number the revision gets, and `max_cost_usd`, the agent's default cap (an agentic agent's or a workflow's), kept by an edit that leaves it out and cleared only by 0 ([spend cap](#spend-cap)), and `output_schema` (agentic only, at most 64 KiB): the JSON Schema the final answer's json block meets (its last fenced one, or the whole answer when it is one JSON object), which a completed run's `result.output` then holds (null when the answer doesn't meet it), kept by an edit that leaves it out. A template's answer schema is set here at apply, and a run a schedule trigger starts is handed that trigger's last completed `result.output` after its message; no other source's runs are, since each of their firings is a different event. Over 32 KiB, a scheduled run is handed only the fields the producing run's schema names in `x-carried`; carried arrays lose entries from the front until they fit, and the run is told how many. A save refuses an `x-carried` that is not unique root property names. The root keyword `x-landed` names the outside call a run is for, as `{"any_of": [{"tool": "post_review", "args": {"event": "COMMENT"}}], "unless": "The review was never posted."}`. When a run whose agent is granted one of those tools ends (its server not connected included) and its journal holds no call to it that succeeded with those arguments, its `review.kind` is `not_landed` and its reason is `unless`, word for word. A run that would read Completed, one cut at its cap or its output limit included, reads Needs review instead, its answer and output kept; a failed run stays failed, its error unchanged, with that review beside it; a run a person stopped or cancelled is left as it is. It is not asked again and does not fail for this, the run's cost and usage are the same as without the keyword, and a follow-up message whose turn makes the call clears the review. `tool` is an MCP tool's own name, with no server prefix, or any other tool's name; `args` (optional) are compared as exact JSON values; `any_of` holds 1 to 8 entries and `unless` 1 to 200 characters. A native or SDK agent's run, a media program's and an attached terminal's are not checked. `checkout` (agentic only): `pull_request` has the server check out, before each run's first turn, the pull request the run's GitHub event names, in `repo/` at its head with its base and merge base, using a read-only token of its GitHub App that the agent never holds ([GitHub triggers](#github-triggers-connect-github)); `none` clears it, and an edit that leaves it out keeps it. A field the store does not keep (`input_schema`) is `422 input_invalid` by name, and so is a definition that can never run here; one this host cannot run yet saves with `warnings` ([models](#models)). The ETag (`home_etag`) is the current revision's id. `GET /agents/{id}` adds `tools`, the tools its current revision grants with each one's provider ([search and fetch](#search-and-fetch)). It also adds `run_blockers` (`x-agentrun-serve: "runblockers/1"`): `{message, fields}` as a start with no overrides would be refused now (`409 agent_not_runnable`), or null. It is always null for an archived, native or SDK agent and for a revision whose MCP tools its first run pins, and the read asks no other service, so under the agent's `max_cost_usd` an OpenRouter decision model's missing price is named only once a save or a start has read OpenRouter's catalog: null is no promise that a start is accepted. |
| `PUT /agents/{id}/definition` | The same body, checked [the same way](#models): a new revision, its parent the current one, made current. Without `skills` the current revision's skill files carry over. A definition that is the current revision already writes nothing, so a PUT sent twice makes one revision. An agent's id and name stay those it was made with (another name is `422` on `definition.name`). Its description is a label kept on the agent, not on a revision: a PUT that names a new one makes the next revision (even when nothing else changed) and writes the description with it in one commit, so a stale or refused edit changes neither; a PUT that leaves it out keeps it. `If-Match` that is not the current ETag is `412 precondition_failed`; the store compares it again inside the commit, so of two edits that read the same revision exactly one lands. The contract's body is taken too: the definition itself, with `If-Match` required (`412` without it) and `definition.version` greater than the current one (`422`). Any such version is taken, and always makes a new revision, the same definition included; the revision is numbered as this server numbers them, the next, and the answer says which; the route reads a body holding `definition` as this one, any other as the contract's. |
| `GET /agents/{id}/revisions` | The agent's revisions, newest first: `revision`, `version`, `parent`, `kind`, `current`, `note`, `created_at` and the `definition`. |
| `GET /agents/{id}/revisions/{revision}/skills` | `{revision, skills}`: every skill file saved with that exact revision, as paths relative to `.agents/skills/` mapped to their text, including supporting files. Read these before preparing a replacement `skills` map for a definition edit; retain the revision's ETag for `If-Match`. An unknown revision or one belonging to another agent is `404 not_found`, never the current revision instead. This read changes nothing and reads no connected agent's source filesystem; a revision without stored skills returns `{}`. |
| `POST /agents/{id}/current` | `{revision}`: one of the agent's revisions becomes current again. |
| `POST /agents/{id}/archive`, `POST /agents/{id}/unarchive` | [Archiving](#archiving): hides the agent and its runs from the lists, or shows them again. Answers the agent, with `archived_at`. |
| `DELETE /agents/{id}` | This server's own route (`x-agentrun-serve: "agentdelete/1"`): [deletes an agent another system owns](#deleting-an-agent-another-system-owns) (one an inline run made) whole, and [purges](#purging-a-run-or-an-agent-made-here) an archived agent made here. `204`; an agent made here not archived is `409 agent_not_archived`. |
| `DELETE /runs/{id}` | This server's own route (`x-agentrun-serve: "purge/1"`): [purges](#purging-a-run-or-an-agent-made-here) a run that is not live, its cost kept in every total. `204`, again on a second `DELETE`; a live run or one awaiting final usage is `409 run_not_final`, and every route of a purged run is `410 purged` but its usage (`runusage/8`). |
| `DELETE /agents/{id}/sign-ins/{key}` | This server's own route (`x-agentrun-serve: "signins/1"`): forgets one of the agent's [saved sign-ins](#saved-sign-ins), at its vendor and here. `409 sign_in_held` while a run that was handed it is running, and for the vendor's settle window after such a run ends or parks. |
| `POST /agents/{id}/runs`, `GET /agents/{id}/runs` | A run of the current revision, or of `revision`. An agentic run's input is `{content: string}`; a workflow run's is what its workflow's input schema takes. `file_ids` names [uploaded](#uploads) files, copied into the run's `work/inputs/` before it starts and named in its first message. `labels` (this server's own, `runlabels/1`) is the caller's map of its own strings for the run: at most 16 keys, each 1 to 63 letters, digits, `.`, `_`, `-` or `/` starting with a letter or a digit, each value 1 to 256 characters with no control character; kept as given, served as `labels` on every read of the run (`{}` when none), never read by the server otherwise, so no place for a secret. The agent's runs, newest first; `label` filters them as `GET /runs` does. |
| `GET /runs` | Every agent's runs, newest first, a page of at most 100; `agent`, `revision` and `status` narrow it, `label=<key>:<value>` (`runlabels/1`, split at the first `:`, once per request) keeps the runs holding that label, `source=<name>` (`runsource/1`, once per request) keeps the runs imported from that source (its name as `imported_from.source` holds it: `claude-code`, `codex`, ...) and `source=live` the runs made here, not imported, `from` and `to` (`runwindow/1`, RFC 3339 date-times with their zone, each once) keep the runs started in [from, to), `model=<provider/model>` (`runmodel/1`, once) the runs that sent at least one request to that model (its exact name as their metrics hold it; a run counts from its first finished turn, as its metrics are written each time a turn ends), and `archived=true` lists only archived ones. `view=light` (`runslight/1`) with `status=working`, and no other filter but `limit` and `cursor`, is for a host that polls which runs still work: `working` holds each run last listed working (`run_id`, `agent_id`, `status`, `state`, `cost.usd`, `cost.cap_usd`, `behind`, and `held` while a runner holds it) and `runs` is empty. It reads the runs' rows and builds no run's view. A run that ended is never in it; one a runner holds may read as it was last listed (`behind: true`), so read the run itself before acting on it, and read a run it leaves out. A failed run's summary carries its `error`, and a waiting run's its `pending`. Without `scope`, here and on an agent's runs, `cursor` and `next_cursor` are the base64url, unpadded, of a decimal offset into the newest-first list (`MjA` reads from row 20); a host that merges this list with runs of its own may compute one from its offset. A page can hold fewer runs than `limit`, or none, while more follow: after a server secret changed, each run's listing is built again (by the server in the background, newest first, or by the first list that meets it), and a page stops starting builds after 5 seconds. So read on from `next_cursor`, never from `limit`, until it is null. |
| `GET /runs/{id}` | The run: its revision, kind, status, state, result, error, `pending` (this server's own, `pending/1`: what a waiting run waits on, by `kind`: `{kind: "question", question, asked_at}` for a question it asked a person (a backend that sets the question a deadline adds `expires_at`; this server sets none); `approval` for a tool call held for a person's approval, with the tool, its arguments and its price; `budget` for a run paused at its cap ([a run paused at its cap](#a-run-paused-at-its-cap)); `{kind: "browser", instruction, completion_condition, asked_at, expires_at}` for its agent's ask for the owner in its browser; or `{kind: "computer", computer: "desktop" \| "phone", instruction, completion_condition, asked_at, expires_at}` for its agent's ask for the owner on its desktop or phone; else null, a stopped turn's included) and cost (`basis` `reported`, `estimate` or `unpriced`, with its model requests' `tokens`: [A run's cost](#a-runs-cost-its-tokens-and-its-basis); $0 before its first model request, a cancelled run's included). |
| `GET /runs/{id}/timeline` | JSON pages with the change-number cursor (`after`, `next_after`, `reset`, `drop`, `has_more`, `final`, `wait_ms` long poll, and this server's own `limit`, 1 to 500 rows a page, default 500), or server-sent events with `Accept: text/event-stream` (`id` is the cursor, `Last-Event-ID` resumes). Rows sort by `seq`; the usage row (`Cost so far`), the run's running total, is always the last row, and moves to the end when a row comes after it. Beside the rows, `in_flight`: what a live run waits on now, each model request sent and not answered (from its booking's `runner.request`, stamped `at` when it left) and each tool call not returned, from when it was sent; empty once the run is final. A request sent or answered is a change of the page, as a row is. |
| `POST /runs/{id}/messages` | To an agentic run: `steer` while the agent works, `answer` when it asked the person, `follow_up` after a stop or after it completed: a completed run opens again, the same run on its own session and store, takes a place under `--max-runs` (it waits for one when none is free), and completes again. A failed or cancelled run (but one that failed because it could not have [the computer its start named](#a-run-on-a-computer-that-exists-already)), an archived run and a run of an archived agent are `409 not_continuable` (a run of an agent [being deleted](#deleting-an-agent-another-system-owns), `409 agent_not_runnable`); a workflow run takes none (`501`). The model gets `content`; a host that wraps the person's words in its own text (an earlier report, turn instructions) sends their words alone as `said` (`messagesaid/1`), which the run's [learning](#learning) keeps in place of `content` (at most 4,000 characters, not empty after trimming, else `422 input_invalid` at `said`; `features.messages.said` says a server takes it: true only while every live runner runs a release of 0.1.0-beta.64 or later or a canary of the server's own build, or while none is there, since the runner that ends the run reads it and an earlier one keeps the whole `content`; while such a runner is there, a message with `said` is `503 unavailable`, retryable, nothing written: send it again once every runner has rolled). A host that cannot send `said` (the person's words past 4,000 characters, or not told apart from its own) sends `learn: false` (`messagelearn/1`) instead: the model still gets `content`, and the run's learning keeps nothing of the message, no correction line and no trace; `learn: false` with `said` is `422 input_invalid` `not_allowed` at `learn`; while a runner that does not know `learn` is there (a deploy that rolls the server before its runners: any runner but a release of 0.1.0-beta.70 or later or a canary of the server's own build; a server built from main between releases refuses it until 0.1.0-beta.70), `learn: false` is `503 unavailable`, retryable, nothing written, as that runner would keep the message's content: send it again once every runner has rolled; `features.messages.learn` says a server takes it, by the same rule: false while such a runner is there. A client that answers one question (a form it showed for it) sends that question's `pending.asked_at` as `question_asked_at` (`messagequestion/1`): the message is then that answer or nothing, `412 precondition_failed` with `details.reason` `question_not_pending` once the run waits on another question or none (answered meanwhile, here or in the console), never a steer or a follow-up; it is checked in the message's write turn, so two answers to one question sent to this server at once write one. |
| `POST /runs/{id}/stop`, `POST /runs/{id}/cancel` | Stop ends an agentic run's turn and leaves the run `input_required` and idle. Cancel ends a run `cancelled` once its process has exited. |
| `POST /runs/{id}/archive`, `POST /runs/{id}/unarchive` | [Archiving](#archiving) one run. Answers the run, with `archived_at`. |
| `GET /runs/{id}/files`, `GET /runs/{id}/files/{path}` | The files under the run's `work/`, raw, one byte range at a time on asking (`Range`, `206`); and its screen recordings under `recordings/` ([A video of each run](#computers)). |
| `POST /files`, `PUT /files/{id}`, `GET /files`, `GET` and `DELETE /files/{id}` | [Uploads](#uploads): a file sent in one call (`POST /v2/files?path=...`, its bytes the body), or reserved and then sent (`PUT /v2/files/{id}`); the server's uploads listed, read and deleted. |
| `GET /agents/{id}/home/files`, and `GET`, `PUT`, `DELETE` on a file's path below it | The files in the agent's home, listed, read, written and deleted ([agent home](#agent-home)). This server's own routes (`x-agentrun-serve: "home/1"`). |
| `GET /stats` | This server's own route, outside the contract (`x-agentrun-serve: "stats/1"`): the agents, the runs (`total`, `active`, `needs_input`, `failed`, `needs_review`, `status_unknown`), each agent's run count, the cost and what is archived, read from the agent store's aggregates and verified source reports; source completion counters are read when needed to separate overlapping usage. Archived agents and runs are left out of every number but `archived`. A completed or cancelled run counts only in `runs.total`, but for an escalated one (completed, waiting for a person's review), which `needs_review` (`stats/3`) counts; `failed` never does. Each running run is in exactly one of `active` (queued or working) and `needs_input` (`input_required`), both from the runs this server holds, and `status_unknown`: a running run it does not hold, or holds as ended before its end is written. `cost.usd` sums the runs that ended with a cost and is null when none did, never $0, with `basis` (`reported`, `estimate` or `unpriced`: [A run's cost](#a-runs-cost-its-tokens-and-its-basis)), or null beside a null `usd`; `unknown_runs` counts the rest. `analytics` (`stats/2`) sums the runs' metrics over the runs not archived that the `from` and `to` query parameters (RFC 3339 date-times to the millisecond, an impossible one or a finer fraction refused; runs started in [`from`, `to`)) and `agent` pick, each optional, 400 when malformed: `filter` echoes them; `totals` (runs, completed, an escalated run included, `needs_review` (`stats/3`), failed, never an escalated run, `runs_with_metrics`, `runs_with_token_metrics`, tokens and each token kind, requests, unmetered, `cost_usd` and `unknown_cost_runs`), `time` (`wall_ms` over the ended runs, `active_ms` where metrics have it), `by_harness_effort`, `by_day` (UTC), `by_source` (`live` or the import source) and the top 20 `tools`. Token totals sum only runs with every token counter reported, counted by `runs_with_token_metrics`; other runs remain in `runs` but cannot hide the known partial total. If runs exist but none reports a complete count, `tokens` is null; an empty scope is zero. Individual token-kind totals remain null when a measured run reports that counter as unknown. `analytics.usage` combines recorded runs and connected source reports ([Unified token usage](#unified-token-usage)). `learning` (`learning/1`) counts the runs that tried to learn over the same filters, from the store ([Learning](#learning)). The query bounds `analytics` and `learning` alone. |
| `GET /runs/{id}/graph` | A workflow run drawn, live: its workflow, the DSL's `workflowGraph`, each node's state (a map's items with their labels and the branch each route took for them, a route's branch), every decision with its receipt (answers, evidence, the state the judge saw, image links), every call with its input and output, and the totals (cost, null when any part is unknown). While the run goes it reads the run process's `live.json`, rewritten every 300 ms, never the run's store, which the process holds; once it ended, its store is read lock-free, so a poll never waits on it and never answers `home_busy`. An agentic run has none (`404`). |
| `GET /runs/{id}/usage` | This server's own (`runusage/1`): what one run cost, line by line: its model requests by model and provider, its paid tool calls by who charged for them, its browser time by provider, its computers' time by provider and resource (`runusage/4`), each line by the attempt it was made in and whether that attempt is billable, with `infra_usd` beside them (`runusage/5`) and the absorbed time of browsers a create race left (`runusage/7`), joining to its `cost.usd` ([A run's cost, line by line](#a-runs-cost-line-by-line)); beside them its browser sessions (`runusage/2`) and the computers it made, each from its create to its proven delete (`runusage/3`). Lines once the run ended; `reason` says why there are none. A purged run's usage outlives its content: its purge keeps this answer, served with `purged: true` and `purged_at` (`runusage/8`). |
| `GET /runs/{id}/trace` | A run's trace, for a person who debugs it: each model request that answered and each tool call as one span, in the order they started. A span has its `kind` (`model` or `tool`), its `name` (the model, or the tool), when it started and ended, how it ended (`status`), and the span it ran under (`parent_id`: the request that made a call, the call a subagent's request was started by). A model request also has its `tokens` (`input` not read from cache, `cache_read`, `cache_write`, `output`, and `reasoning` where reported), and its `usd`. A tool call also has the head of its arguments and of its output, as its Timeline rows show them, and what was charged under it (`usd`, `charged`, `not_metered`). A call that asked for approval ends as its approval did: `waiting` until it is answered, `refused` on a deny, `interrupted` when it was withdrawn with its run. Nothing is measured again or estimated: `model_requests` says what the run's record keeps. `priced`: each request is a span with its cost. `tokens_only`: a workflow run. Its model nodes' requests carry tokens and no cost, since the run's cost is its booking's; each of its decisions (a judge's, a route's, a verify's request) is a span too (`decision: true`), named by the model its provider answered with and labelled by its node, with its own cost. On any harness, a request this server sent beside the harness's own through the session's model proxy is a span too, with its booked tokens and cost: a learned workflow's model node's, under the workflow's call, labelled by its node (`agent_label`) with the `tier` it named, where the call's record says which node it was (else labelled `learned_workflow`), and a replay's or an audit shadow's grader's, labelled `grader`. `not_recorded`: a CLI harness's record keeps no request, so its trace is its tool calls. A computer's own time is its provider's to bill and is in no span. Readable while the run goes; one read serves the run's first 2,000 spans and counts the rest in `dropped`. Its words are cut as the Timeline's are, and a run whose handed sign-in can't be read back is refused (`403`), as its graph is. The console's Dev tools tab reads it. |
| `POST /runs/{id}/pause`, `POST /runs/{id}/resume` | A workflow run: what is in flight finishes, and no node, model call or decision starts until it is resumed. Its status reads `paused`, and stays so across a server restart. An agentic run is `501`, an ended one `409`. |
| `POST /workflows/validate` | `{workflow, tools?}`: every issue a save would refuse (`[{path, code, message}]`, the DSL's validation with code not run) and what this host lacks as `warnings`. Writes nothing. A refused save's `422` carries each issue as a field under `definition.workflow`, with its `code`. |
| `GET /settings/tool-keys`, `PUT` and `DELETE /settings/tool-keys/{id}` | [Tool keys](#tool-keys), this server's own routes (`x-agentrun-serve: "toolkeys/1"`): each key's fields by name and where each is set, never a value; save one sealed, or forget it. |
| `GET /settings/mcp-server-names` | The saved MCP servers' names alone (`mcpservernames/1`), sorted, with the token, also [API-only](#api-only): no URL, auth type, header or tool. |
| `GET /settings/mcp-servers/{name}/composio-id` | One saved server's Composio server ID (`mcpservercomposioid/1`), or null for another source, with the token, also [API-only](#api-only): no URL, account or credential. |
| `GET /settings/mcp-servers`, `POST /settings/mcp-servers/preview`, `GET`, `PUT` and `DELETE /settings/mcp-servers/{name}`, `POST .../{name}/refresh`, `POST .../{name}/oauth/start`, `GET /settings/mcp-servers/oauth/callback` and `GET .../oauth/client.json` | [MCP servers](#mcp-servers), this server's own routes (`x-agentrun-serve: "mcpservers/1"`): preview a remote MCP server's tools, save it with its credential sealed, read it back without the credential, refresh its tools, forget it, or [sign in to it with OAuth](#signing-in-with-oauth) (the callback and the client document take no token). |
| `GET /settings/tools`, `PUT /settings/tools` | This server's own: the providers of `web_search`, `web_fetch` and `browser` ([search and fetch](#search-and-fetch)). |
| `GET /runs/{id}/browser` | This server's own (`x-agentrun-serve: "liveview/1"`): the run's live browser view for the owner, `{state: "off", reason}`, `{state: "none"}` or `{state: "live", viewer}` ([the live view](#the-browsers-live-view)). |
| `POST /runs/{id}/browser/hand-back` | This server's own (`liveview/2`): the owner's answer to the agent's ask for them in its browser, `{outcome: "done" \| "cancelled"}`; the first answer wins, a different one is `409 handoff_answered` ([the live view](#the-browsers-live-view)). |
| `GET /runs/{id}/computer` | This server's own (`computer/1`): the run's live computer view for the owner, one family for every kind, `{state: "off", hold, why?}`, `{state: "none", kind, hold}` or `{state: "live", kind, viewer, hold}`, its viewer under `/runs/{id}/computer/live/`; the browser is kind `browser` here, beside its own route ([the live view](#the-browsers-live-view)). |
| `GET /computers/providers`, `POST` and `GET /computers/held`, `GET` and `DELETE /computers/held/{id}`, `POST /computers/held/{id}/call`, `POST /computers/held/{id}/exec`, `GET /computers/held/{id}/exec/{process_id}`, `POST /computers/held/{id}/push`, `GET /computers/volumes`, `DELETE /computers/volumes/{name}` | This server's own (`heldcomputers/1`): [a computer held for you](#a-computer-held-for-you), from the best provider here: the providers ranked for a kind and needs, each other one skipped saying why; a start that falls back past a provider that can't (201 once up, 202 with `wait: false`, an `Idempotency-Key` replaying it); the ones held; one read (a start's id moves it on); its protocol calls; a command in the background, held while it runs; its release, answered once its run ended. 409 `computer_unavailable`, `computer_cleanup_unconfirmed` and `computer_not_released` are theirs. |
| `PUT` and `DELETE /push/devices/{device_id}` | [Push notifications to a phone](#push-notifications-to-a-phone), this server's own routes (`x-agentrun-serve: "pushdevices/1"`): off unless the server starts with `AGENTRUN_PUSH_DEVICES=1`. |
| `GET` and `POST /settings/api-keys`, `DELETE /settings/api-keys/{api_key_id}` | [API keys for your apps](#api-keys-for-your-apps), this server's own routes (`x-agentrun-serve: "apikeys/1"`): the keys the owner makes in the console, each shown once and kept as a keyed hash. Making and revoking take the owner's signed-in session. |
| `GET`, `PUT` and `DELETE /settings/webhook`, `POST /settings/webhook/test`, `GET /settings/webhook/deliveries` and `POST .../deliveries/{webhook_id}/redeliver` | [Webhooks](#webhooks), this server's own routes (`x-agentrun-serve: "webhook/1"`): the URL run notices are POSTed to, signed by the Standard Webhooks spec; never its secret but once. |
| `GET` and `POST /triggers`, `GET`, `PATCH` and `DELETE /triggers/{id}`, `POST /triggers/{id}/fire`, `GET /triggers/{id}/firings`, `POST` and `PUT /triggers/{id}/secret`, `POST /hooks/{id}` (no token: [signed](#webhook-triggers)) | [Schedules](#schedules), this server's own routes (`x-agentrun-serve: "trigger/1"`): schedules that start an agent's capped runs, each firing once, and their history. |
| `GET /templates`, `POST /templates/{name}/apply` | [Templates](#templates), this server's own routes (`x-agentrun-serve: "templates/1"`): the template packages it ships, and an apply that makes one's agent and triggers, all or nothing. |
| `GET /marketplace/templates` | [Templates](#templates), this server's own route (`x-agentrun-serve: "marketplace/1"`): marketplace.agentrun.ai's templates as this server read them, each with the package here that it is. |
| `POST /mcp` | This server's own route (`x-agentrun-serve: "mcp/1"`): the [MCP endpoint](#for-coding-agents), Streamable HTTP with one JSON-RPC message per POST (`server/discover`, `tools/list`, `tools/call`, and the Tasks extension's `tasks/get`, `tasks/update` and `tasks/cancel`, at protocol 2026-07-28, with no handshake; `initialize`, `ping`, `tools/list`, `tools/call` at the 2025 and 2024 revisions), answered as JSON, stateless. Its twenty-nine tools call these routes in process with the caller's token. The Bearer token only, never the page's cookie; a browser `Origin` other than this server's own is `403`; any other method is `405`. |
| `GET /usage` | The runs' costs, by meter, agent, key, day or region (`key` and `region` are one line, `local`). By meter, `tools` holds the runs' paid tool calls and the workflow decisions Parallel charged on its own API, as `cost.tools_usd` does; `browser_time` their browser sessions' time; and `compute_time` (`computemeter/1`) the time of the computers they made, what each run's ledger booked for it (the sum of its `GET /runs/{id}/usage` `compute_time` lines), in dollars alone. A run of unknown cost adds what it is known to have spent so far (its `so_far_usd`: each priced charge, browser time and paid tools included) and is counted in `unpriced_runs` (in the total and in each line it is unknown on), so no sum is ever null, it never passes as $0, and a total is never below a line of its own: with `unpriced_runs` above 0 the total is a lower bound. `basis` says how the costs were reached ([A run's cost](#a-runs-cost-its-tokens-and-its-basis)). |

Quotes answer `501 unsupported_here` naming the feature. Home export and import (`GET` and `PUT /agents/{id}/home`) and
`POST /runs/{id}/kill` are not served here either: they answer `501 unsupported_here` naming `home.export`,
`home.import` or `runs.kill`, after the token and before any lookup, so an agent or run that is here and one that is not
get the same answer. The served document leaves them out (its `info.x-agentrun-serve.not_served` lists them).
Capabilities declare each of the four false. No run waits out `input_wait_s` here (`null`). `limits.max_cost_usd` is the highest cap a run may name: `null` here, as any cap
above $0 is taken; it does not mean caps are unsupported ([spend cap](#spend-cap)).

### Unified token usage

`GET /stats` includes `analytics.usage`, the dashboard's single reported token total across recorded runs and
connected source sessions. It contains `tokens`, uncached `input`, `output`, `cache_read`, `cache_write`, `by_day`
and `by_harness`. A source's inclusive input plus output can establish its total even when its cache breakdown is
unavailable; the unavailable breakdown remains null. Run counts, outcomes, time and cost retain their existing
meaning and do not treat an observed session as a completed run.

`known_runs` counts usable run contributions; `unknown_runs` marks missing counters or unresolved overlap.
`observed_sessions` counts source identities with usable reports in scope, including when another view supplies
the selected total; `unknown_sessions` marks missing or
incomplete source coverage. Known and unknown counts can overlap: a selected aggregate can supply a lower bound
without proving complete coverage. A verified native session hash and runtime link observations to CLI prompt windows,
native runs, SDK runs or imported sessions. Same-source aggregates are added only when their windows prove they
do not overlap. When retained daily source reports and run counters may overlap without an exact intersection,
the result is a conservative lower bound and `unknown_runs` marks incomplete coverage, even when every source
reported its counters. Offline prompt captures may arrive on a later day, so server timestamps alone do not
prove their usage is separate from source day buckets. An imported root can include descendants with no retained
identity. When its journal exactly reconciles with its saved counters, the root’s own usage can be separated and
counted against source reports. Its full aggregate remains an alternative to the same runtime’s native total;
the larger coherent view is retained, never added to that total. An unavailable or inconsistent journal uses the
same conservative alternative. Unresolved descendant coverage stays in `unknown_runs`.
CLI/SDK run metrics may also contain reflection in a separate session. When both the full metrics and immutable
source completion counters are known, their nonnegative difference remains included. Historical CLI native
reflections can themselves appear in source observations; when that overlap is possible, their full run is a
runtime alternative too. Purged runs retain numeric counters but no private source identity: native counters
remain conservative alternatives to potentially overlapping source views. Otherwise an unproven remainder is
counted in `unknown_runs` coverage rather than silently discarded or guessed as zero.
Historical identity remains valid when learning is
disabled or revoked. Archiving a learning profile does not disconnect its observed source. With compatible
polling connectors, each native request contributes once to the workspace, even when collectors watch the
same files. Later cumulative Claude Code readings update that request on its earliest reported UTC day.
Distinct identified requests from different collectors can therefore contribute on the same day. For older
reports that carry only aggregate counts, the server chooses the largest coherent view of a verified session
on each day. Its coverage can be incomplete.
Unbound observations have no native identity proof and remain distinct. Display names and project labels never
establish identity, so an unbound collector cannot deduplicate a separately recorded run.

Run tokens use the run's start date. Source tokens use the UTC day on which usage was observed, not a session's
lifetime total or an inferred request date. Only daily buckets fully inside `[from, to)` are counted; `partial_days`
reports boundary days excluded because their aggregate cannot be split exactly. With no `to`, today's reported
usage is included. Source history is retained for 90 days; `retention_limited` says the requested range extends
beyond it. These figures are reported coverage, not a claim that unobserved history cost zero.

`agent` may select a recorded agent and its associated sessions, or a connected session id (`os_...`) for only that
session's usage. The latter selects no recorded runs. It does not import or create an agent definition.

### Feed triggers

A feed trigger starts a run for each new or updated item in one or more feeds: RSS (2.0 and 1.0), Atom, JSON Feed, or a
plain JSON list such as GitHub's pulls API. It polls, as the email trigger does, so nothing outside has to reach the
server.

**The source.** `{kind: "feed", urls, every_s?: 900, items?, id?, accept?}`. `urls` is 1 to 20 `http` or `https` URLs,
no two alike, each read every `every_s` seconds (the schedules' bounds). `items` and `id` are JSON Pointers for a JSON
list: where its array is (`""`, the whole answer, by default) and where each item's id is (`/id` by default). A rule's
`accept` takes the event `item`; its `where` reads the payload.

**From the first poll.** A feed trigger starts watching at its first poll: making it, or turning it on again, polls at
once and answers when that poll has (10 s at most). The items already in its feeds start no run, and the check says so
(`Watching <feed> from now: the 25 items already there won't start runs.`). Turning it on again forgets what it read, so it
starts again from that poll; editing it keeps what it read. A URL added by an edit starts the same way at its own first
read.

**What fires.** Each item fires once, and again when its `updated` time moves past the one it fired on (an
incident that is updated); items with no id are told apart by link, then by title and date. Each URL keeps the keys of
the items it has seen, the larger of 1,000 and twice the feed's length, so an item that drops off and comes back stays seen.
One poll starts 20 runs at most across all its URLs, oldest first; the rest wait for the next poll, which the check says
(`Read <feed>: 26 new, 6 more at the next check.`). Each read is conditional on the last ETag and Last-Modified, and a
`304` reads nothing. A JSON list's item has no feed date of its own: it fires once, and again with `update: true` only when
the source names an `updated` pointer (`"/updated_at"`) and the date there moves on. An item first seen with no date there
does not fire when it gains one.

**When a feed fails.** A read that fails (no answer, an HTTP error, a body that isn't a feed) is said in the trigger's last
check and read again at the next poll; nothing it saw is lost. A `410`, or a `404` three checks running, stops that URL:
it is no longer read and the check names it. The trigger turns itself off (`source_unreadable`) only when every URL it
reads has stopped; edit its `urls`, then turn it on again.

**Where it may read.** The same address check as an [MCP server](#mcp-servers)'s requests: no private, link-local or
loopback address and no address of this machine, every address a name resolves to checked and the one dialled checked
again, each redirect (5 at most) checked as the first URL is. Plain `http` is read on a public address only; a private host
the owner allows for MCP sign-in is read over `https` only. A read takes 20 s at most and a body over 5 MB is refused.
A feed that declares an entity in a DTD is refused.

**The payload.** An RSS, Atom or JSON Feed item: `{id, link, title, published, updated, author, summary, categories,
feed: {title, url}, update}`, with `summary` as plain text of 4,000 characters at most and `update` true when the item
was seen before and has been updated since. A JSON list item: `{id, link, title, item, update}`, `item` the raw object (cut down,
with `item_truncated`, when it would pass 16 KB). A JSON list's source may name `fields`, 1 to 50 JSON Pointers into an
item (`["/number", "/title", "/html_url", "/user/login"]`): `item` then keeps only those, each at its own place, before the
16 KB cap, so a pull request that is large whole fires without `item_truncated`. A run it starts is titled `Feed <trigger name>: <item title>`, and its payload is marked untrusted.

### API only

`AGENTRUN_API_ONLY=1` is for a server that runs behind its caller's backend and is never opened in a browser. It
serves these routes alone:

- a run's launch (`POST /agents/{id}/runs`, `POST /runs`), read (`GET /runs/{id}`), lists (`GET /agents/{id}/runs`,
  `GET /runs`), timeline, messages, stop, cancel, kill (`501` here, as above), cap raise (`PATCH /runs/{id}`) and grade
  (`PUT /runs/{id}/grade`);
- a run's usage lines (`GET /runs/{id}/usage`): what its `cost.usd` joins, by meter, cut of the host's secrets as the
  run's read is; and its trace (`GET /runs/{id}/trace`), whose model and tool spans are cut as its timeline is;
- its files (`GET /runs/{id}/files`, `GET /runs/{id}/files/{path}`) and [uploads](#uploads) (`/files`);
- an ended run's share bundle (`GET /runs/{id}/export`, with its `?restore=`), the `agentrun.share/1` document the full
  server answers, cut by the same scrubber: `409` before the run ends. A workflow run's bundle carries its graph, cut,
  where `GET /runs/{id}/graph` stays refused. The share preview page (`/share/{run}`) is the console's, refused here:
  `agentrun share RUN --out FILE` writes the bundle;
- an agent's Archil disk (`GET` and `DELETE /agents/{id}/archil`);
- the [delete of an agent another system owns](#deleting-an-agent-another-system-owns) (`DELETE /agents/{id}`), for
  the backend whose inline runs made it;
- the [purge of a run](#purging-a-run-or-an-agent-made-here) (`DELETE /runs/{id}`) of such an agent, for that
  backend: it erases one user's runs where deleting the agent, which every user's runs share, would take them all. A
  run of an agent made here (a deploy's, below) is purged the same way, since the token may archive and delete that
  whole agent, every run of it purged;
- the computer settings' two reads, for a backend to check before it launches: `GET /computers` (each provider, its
  key names and whether each is saved, and whether it is ready) and `GET /workspace/archil` (whether runs' folders are
  on Archil, and whether its account key is saved). Neither answers a key's value. Their writes, tests and key choices
  are the console's, refused here;
- what an agent learned, for the backend whose runs it learned from: the loop's compile turns
  (`GET /agents/{id}/learning/loop`), each learned workflow's promotion and what serves
  (`GET /agents/{id}/learning/promotions`), the audit ledger of the workflows that serve
  (`GET /agents/{id}/learning/audits`), the cost per run (`GET /agents/{id}/learning/cost`) and a run's learning
  (`GET /runs/{id}/learning`), each cut of the host's secrets as the console's reads are; and its reset
  (`DELETE /agents/{id}/learning`, the agent and its runs kept), its one learning write served here;
- a run's hosted machine fetching this server's computerd build (`GET /computers/daemon`), with the token its create
  minted;
- the [held computers](#a-computer-held-for-you), for a backend that holds computers for its users' code: the providers'
  ranking (`GET /computers/providers`), a computer's start, list, read and release (`/computers/held`), its `call`,
  `exec` (and a command's end, `GET /computers/held/{id}/exec/{process_id}`), `push` and `ports`, and the named volumes
  its starts kept (`GET` and `DELETE /computers/volumes`). Each runs on the operator's provider keys, whose save, test
  and choices stay refused here. In a workspace each is the workspace's own: another workspace's computer or volume
  is the `404` a missing one gets, and a held computer's named volumes are the workspace's own at the provider;
- a script whose calls the backend answers (`POST /scripts`), for a backend that gives its users code mode over its own
  API: the script runs here in the jailed child (`AGENTRUN_SCRIPT_JAIL=required`, else `503 script_jail_off` and
  nothing runs), and the answer is its stream of JSON lines (`application/x-ndjson`): its id, each call as the script
  makes it, a tick every 10 s, and its end. The backend makes each call as its user's own request and posts the answer
  (`POST /scripts/{id}/answers`, `{n, ok, value}` or `{n, ok: false, message}`); this server answers none of the calls
  and holds nothing of the backend's. `DELETE /scripts/{id}`, or the stream's close, kills the script. 8 scripts run
  at once (computers_code's among them) and 2 of one workspace's (`429 too_many_scripts`); in a workspace a script is
  its own, another's id the `404` a missing one gets. The scripts are held in the server's memory: of [several
  servers on one store](#several-servers-on-one-store-postgres), any passes a script's requests on to the one that holds
  it. The server's own token alone, sent for no
  person;
- `GET /capabilities`, `GET /health`, `GET /live`, `GET /usage` and `GET /capacity`;
- the names of the MCP servers saved here (`GET /settings/mcp-server-names`, `{names}`), never a URL or a credential:
  a backend that builds runs from saved servers holds back a job whose server isn't saved, before its launch is refused;
- a saved server's Composio ID (`GET /settings/mcp-servers/{name}/composio-id`), never its URL or credential:
  a backend can check the saved server's auth configuration before it binds a connected account to a run;
- the prices this server meters computer and browser time at (`GET /settings/prices`), each a decimal string with
  its source, never a key: a backend bounds a run's budget in this server's figures before its launch;
- a deploy, for a backend that deploys agents here: a template's apply (`POST /templates/{id}/apply`, a redeploy with
  its `agent_id`), the agent's read (`GET /agents/{id}`), its revisions (`GET /agents/{id}/revisions`), a rollback
  (`POST /agents/{id}/current`), and its archive and unarchive (`POST /agents/{id}/archive`, `/unarchive`). The archive
  is what its delete (`DELETE /agents/{id}`) needs first. With the [launch hook](#launch-hook) set, the apply makes the
  package's schedule and feed triggers, and every firing that starts a run goes to the backend, which starts it through
  the API with the keys and budget it sends, a trigger the agent had before the profile included; the unarchive turns
  them on again. Without the hook it makes neither (`not_set_up_here`: set the hook, or start those runs through the
  API), and a trigger the agent already had stays as it was. An enabled one that starts runs stays on, but with no hook
  each of its firings fails (`unsupported_here`, naming the hook's settings) and starts no run here, so it turns itself
  off after five in a row; the skip's warning says so. An apply makes no webhook
  trigger, in a workspace or not (`not_an_option`), since its answer shows no signing secret: one is made with
  `POST /triggers` in a workspace (`AgentRun-Workspace`) alone, whose first answer shows it once
  ([Workspaces](#workspaces)). It fires on a signed request to its own hook (`POST /hooks/{trigger_id}`, no token),
  which this profile serves only with the launch hook set and only for a webhook trigger whose firings start a run. A
  GitHub, Composio or email trigger is never made here, hook or not, since this profile refuses the hook or setting each
  needs (`not_an_option`).
  Each skipped trigger is a warning under `warnings` (`triggers.<i>`), and the dry run (`dry_run: true`) plans it as
  `skip` in the same words;
- the triggers, for a backend to see one that is off and turn it on again: their list (`GET /triggers`), one
  (`GET /triggers/{id}`), its firings (`GET /triggers/{id}/firings`), and its turn on or off
  (`PATCH /triggers/{id}` with `{"enabled": true}` or `{"enabled": false}`; from the CLI,
  `agentrun triggers update <id> --enabled` or `--no-enabled`). A trigger whose firings failed 5 times in
  a row turns itself off (`disabled.reason` `auto_paused`), and there is no console here to turn it on in.
  A firing its host was too busy to take is not counted. With this
  token and no workspace, the PATCH takes `enabled` alone (any other field is `422 not_allowed`; a request in a
  workspace changes any field, [below](#workspaces)), and turns on only a schedule, a feed or a
  webhook (made in a workspace), with the launch hook set (`422` under `enabled` otherwise, since its firings would start
  runs on this server's keys or wait on a hook this profile refuses). Turning one off always works. Making, deleting or
  firing a trigger, and its secret, stay refused to it;
- a Composio server's save (a new name, or a server the token saved) and the delete of a server the token saved, for a
  backend that grants its runs Composio tools. The token here never writes a secret, so the save keeps none:
  - a Composio server (`PUT /settings/mcp-servers/{name}/composio`) names its key with
    `"api_key_env": "COMPOSIO_API_KEY"` or `"AGENTRUN_COMPOSIO_API_KEY"`, never `api_key` (still `403`). The server keeps the variable's name, never its
    value, and reads the value it and each runner were started with at each use: the save's calls to Composio, each
    run's connection and the delete's. A new value takes effect once they start again with it. These are the only
    names taken (`422 invalid` for any other), and the selected variable must be set when the server is saved (`422 missing`). A
    run of a server whose variable is unset is refused before it starts (`409 agent_not_runnable`), naming it; it never
    runs without the server's tools. `toolkit`, `tools`, `auth_config_id`, `price_usd` and `user_id: "per_run"` work as
    they do on the full server;
  - Both project keys are secrets: give each configured key to the server and to each runner. The launcher hands it to each over a
    pipe, so neither process's environment holds it, and no run is handed it: the runner sends it only as the MCP
    header of a Composio server the run is granted a tool of, and a run granted none gets nothing of it;
  - `GET /capabilities` advertises the supported names in `features.mcp_client.composio_key_envs`. Read it before
    saving a server for a second project; an older server that omits it does not support the second key. On a server
    that serves others, read it with the token: an unsigned read lists none. Each saved
    server records its selected name; re-saving that name with a different project key is `422 not_allowed` before
    Composio is called. Use separate server names for separate projects; a missing project key never
    falls back to the other key. Upgrade both the server and every runner before saving servers with the new name.
  - the body names no address and no headers (`url` or `headers` is `422 not_allowed`): Composio answers the server's
    address, and the key read from the variable is only ever sent to Composio's own origin, fixed in code. A server
    whose saved address is anywhere else is refused by name wherever that key would be read (a refresh, a run's start),
    and nothing is sent;
  - a save over a saved name and a delete (`DELETE /settings/mcp-servers/{name}`) take only a server the token saved.
    One saved any other way (by the owner, sealing a credential or not) is `403` to both, it stays as it was, and
    nothing is sent to Composio. An owner's save over a server the token saved makes it the owner's once it lands (one
    refused with `412` leaves it the token's), and one that lands while the token's is under way wins: the token's is
    `412`;
  - the token's Composio save never uses an auth config a server the owner saved uses: an `auth_config_id` naming one
    is `403`, and so is the save when the toolkit's own auth config, as Composio answers it, is that one, before
    anything is made at Composio; both say so in the same words. An `auth_config_id` Composio answers under another id
    (another letter case, say) is `422` under it, for any save. An `auth_config_id` naming one that another server the
    token saved made is used, and that server's record still says it made it, so only its delete removes the auth
    config at Composio, or, while this server still uses it, hands it to this one, whose delete then removes it;
  - the token's Composio user has a namespace of its own: a save that is not `per_run` reaches Composio, and its server
    calls, as `agentrun.token.<user_id>` (no `user_id`: `agentrun.token.agentrun`), a user that, through this install,
    only the token's own connect link connects (the Composio dashboard, or another client of the same Composio project,
    can connect any user id), so its `user_id` is at most 113 characters. No save names a `user_id` starting
    `agentrun.token.` in any letter case, the owner's included: `422` under `user_id`, before anything is sent;
  - nor does the token's save stand on a connected account it did not connect: when Composio already has ACTIVE
    accounts for that user under its auth config, the save is `403` before anything is made, unless a server the token
    saved holds each of them as one it made (connected through the token's own link). The lookup reads 50 accounts a
    page, at most 10 pages (500 for that user and auth config): past that the token's save is `403`, since it can't
    check them all, and an owner's save goes on with the ones it read. That check sees the accounts there when the token
    saves; the namespace is what keeps the user the token's after it, since no save here names it;
  - a run's binding of a per-run Composio server (`mcp_auth.<server>`, `{composio_user_id, connected_account_id?}`)
    never calls as a user the owner calls as here, since every caller here is the token: its `composio_user_id`, in any
    letter case, is not the preset's default user (`agentrun`), its tool-listing user, or any user a server the owner
    saved (no token's mark on its record) stands on, by its preset record, the account its refresh kept or its address,
    else `422` `not_allowed` under it, before any account is looked up. Any other user is the caller's: a backend's
    own bare user id or one in the token's namespace alike. A `connected_account_id` it names is
    one Composio lists under that user for the server's toolkit, read at the start or the message that hands it with the
    server's key, 50 a page and at most 10 pages, as the save's lookup reads; one Composio answers under another user,
    or with no `user_id`, never counts. An account it doesn't list there is `422` `not_allowed` under `connected_account_id`, and so is one
    past those 10 pages, in words of its own, since it can't be checked. Composio not answering that read is `424`
    (`upstream_failed`): a run's account is never taken unchecked. Each refusal says which check refused it, nothing is
    started, and none quotes what was sent. A run's claim reads the same check again (one sealed before it, or before
    the owner's server was saved), its calls refused unsent. What it can't see: the per-run server lends this install's
    Composio key, so a binding may name a user the owner connected only at Composio (its dashboard, or another client of
    the same Composio project) with no record here, and call as that user. Save a per-run Composio server only with a
    Composio project whose users are all the token's backend's. On the full server the owner's runs bind as before;
  - a server the token saved before the namespace (0.1.0-beta.56 and earlier) calls as a user outside it, which may be
    the owner's: every run's claim of it is refused unsent, in words that say to delete it, and the start names each such
    server in one log line (`api_only_composio_outside_namespace`), never its user or address. Delete it, then save it
    again: the new save is namespaced and returns a connect link for it. Where a server the owner saved stands on its
    auth config, which is the case a takeover leaves, a save over it is `403` (the auth config rule above), so it can only
    be deleted, and the refusal says so. Where none does, a save over it moves it to the namespaced user and returns a
    connect link; that save deletes at Composio every account the server's record holds as made here under the bare user
    (the one its own link connected, or one handed to it), unless another saved server stands on it (that one then owns
    it), and keeps an account it found there, which was never its own.

  The names route above is the listing: there is no list or read of a server's address, auth or tools here. The
  generic save (`PUT /settings/mcp-servers/{name}`) is a `404` unless the operator names the MCP origins it may save at
  or the server names a model gateway (below), so by default the token saves no server at an address or with headers of
  its own. The preview is a `404` on the same terms. The refresh, sign-in, Composio tool listing and every other MCP settings route stay refused. On the full server the token's `api_key_env`
  is `403`, as `api_key` is: the owner's session saves a Composio server there either way;
- a per_run MCP server's save at an origin the operator names: `AGENTRUN_API_ONLY_MCP_ORIGINS`, comma-separated
  http(s) origins (`https://mcp.example.com`), a plain setting. With it, the token's `PUT /settings/mcp-servers/{name}`
  saves `"auth": {"type": "per_run"}` at a listed origin, and each run hands its own credential in `mcp_auth`. Its
  `POST /settings/mcp-servers/preview` lists the tools of the same body before the save; any other preview body, a
  saved server's name alone included, is `404`. A body that carries a credential is `403`; so is a save over a server
  the token did not save or one that seals a credential, in words that name the server and say which. Any other origin
  or auth type, or a Composio server's name, is `404`. A wildcard, an entry that is not an http(s)
  origin alone, or plain http to a host other than a loopback one (127.0.0.0/8, ::1, localhost) stops the start, and a
  loopback origin also needs `AGENTRUN_MCP_ALLOW_LOOPBACK=1`. The list holds past
  the save: a per_run server the token saved at an origin not listed is refused, and nothing is sent to it. Unset, the
  list is empty, so on an upgrade list each such server's origin first, or re-save it from the owner's signed-in
  session with API-only off; the start names the servers off the list in one log line (`api_only_mcp_off_list`), never
  their addresses. A server the owner's session saved is not governed by the list, and its runs' `mcp_auth` still
  goes there;
- an MCP server on the model gateway, when the server names one (`AGENT_MODEL_BASE_URL`): the token's
  `PUT /settings/mcp-servers/{name}` saves `"auth": {"type": "gateway"}` with its path on the gateway as `url`
  (`/mcp/<server>`), and the preview lists the same body, whatever `AGENTRUN_API_ONLY_MCP_ORIGINS` lists. Its url can
  only be a path on the operator's own gateway, which already carries every model request, and it keeps no
  credential: `auth.headers` only list its tools at the save, and each run calls it with its own model key. A save may
  declare the server's tools instead (`tools`, each `{name, input_schema, ...}` by its own name): with no
  `auth.headers` nothing is sent to the gateway and the declared tools are kept as a listing's, except over a server
  at the same `url` a listing filled, whose listed tools it declares are kept as listed; with headers the listing is
  kept and a tool it lists that is not declared refuses the save. A server with no gateway refuses such a save, `422`
  under `url`;
- a workspace's `per_run` MCP server at any public https origin: `AGENTRUN_API_ONLY_WORKSPACE_MCP_PUBLIC_HTTPS=1`
  (off by default; `1` or `true` on, `0`, `false` or unset off, any other value stops the start). With it, a
  workspace's token (the `AgentRun-Workspace` header) saves and previews `"auth": {"type": "per_run"}` at an https
  origin `AGENTRUN_API_ONLY_MCP_ORIGINS` does not list, and its runs use it. Plain http, or any other scheme, is the
  refused route's `404`, and so are headers, a bearer token and a Composio server there: those stay at the listed
  origins, and the token with no header still saves at the listed origins alone. Every request to such a server, at its
  save, preview and refresh and at each request of a run's calls, resolves its name then and is sent only to a public
  address it resolves to, the connection pinned to the address checked: never loopback, a private network (10/8,
  172.16/12, 192.168/16, fc00::/7, CGNAT 100.64/10), link-local (169.254/16, fe80::/10, cloud metadata
  169.254.169.254 and `fd00:ec2::254` among it), `0.0.0.0/8` or `::`, an IPv4-mapped IPv6 address of any of them, or a
  literal address in the URL in any of them, whatever `AGENTRUN_MCP_ALLOW_LOOPBACK` or the owner's private hosts allow.
  The metadata names (`metadata.google.internal`, `metadata.goog`, `metadata`, `instance-data`,
  `instance-data.ec2.internal`) are refused by name. A name that resolves public at the save and inward later is
  refused at that request, nothing sent. No redirect is followed: at a save or preview a `3xx` is `422` (reason
  `redirect`), and in a run the call fails with nothing sent past it. A refused save is `422 not_allowed` at `url`; a
  refused call says so to the model. The setting is held in the store with the list: a server saved under it whose
  server later starts without it is refused at its runs, as one off the list is;
- a run's desktop or phone, for a backend that shows its user the live view and lets them take over: see below.

Here a run's computer routes take the server's token. `POST /runs/{id}/computer/viewer` mints a 5-minute link on
`AGENTRUN_PUBLIC_URL` that opens that run's live page and socket until the run ends (API doc).

Every other address is `404 not_found`, answered before the request is read further: the console at `/` and its
assets, sign-in and setup, every other `/settings` route, `POST /mcp`, every other trigger route, the triggers'
`POST /hooks/{id}` without the launch hook and any path under a hook, the agents list, an agent made or edited through `/agents`, the templates list and every other
template route, `/openapi.json`, `/llms.txt` and a browser's live view. It has no accounts: there is no page to sign in
to, so no setup code is printed. The token works as it does on every route served. Unset, `0` or `false` serve the
whole server, as before; any value other than these and `1` or `true` stops the start, in words.

So on an API-only server a run is launched inline (`POST /runs` with its definition), on an agent a template's apply
made, or on an agent made before the profile was turned on.

#### Workspaces

A backend in front of an API-only server can keep each of its tenants to its own rows: it names the tenant's workspace
in the `AgentRun-Workspace` header, 1 to 128 letters, digits, `:`, `.`, `_` or `-`, an opaque name the server keeps and
never checks against anything. The header is taken only on an API-only server and only on a request a server token
(`AGENTRUN_TOKENS`) opened; anywhere else, or malformed, it is `400 bad_request`. `AGENTRUN_WORKSPACE_TOKENS` lists the
ids of the tokens whose every request must carry it (comma-separated): such a token without it is `403 forbidden`, so a
backend that forgot the header is refused rather than handed every tenant's rows. A request with no header is served
as before.

A request in a workspace can start a run inline (`POST /runs` with `external`). The other operations it is served are
the runs' reads and lists (`GET /runs`, `/runs/{id}`, its timeline, files,
export, usage, graph and trace), a run's message, stop, cancel, cap raise, pause, resume, archive, unarchive, grade, held start
and purge (`DELETE /runs/{id}`); the agents' list, read, create, revisions, definition and current revision,
archive, unarchive, delete and package, a revision's skills, its home's list, reads and removals (not a write: nothing
bounds a home's size on a disk the workspaces share), a run started on one, and its Archil disk (`/agents/{id}/archil`,
read and removed); what an agent learned (`GET /agents/{id}/learning`, its log `/learning/log` and a workflow draft's
file `/learning/files/{file}`) and a run's learning (`GET /runs/{id}/learning`), each answered as a server that is not
API-only answers them (with no header, an API-only server serves only the run's learning of the four); the computers this server offers (`GET /computers`, never a paired computer of the operator's) and the
runs of the workspace's own going on one (`GET /computers/running`); its own held computers (`GET /computers/providers`,
`/computers/held` and each one's read, release, `call`, `exec`, `push` and `ports`, and `/computers/volumes`: another
workspace's computer or volume is the `404` a missing one gets, and a held computer's named volumes are the workspace's
own at the provider); a workflow's check (`POST /workflows/validate`); the
templates' list, read, import, apply and delete (a bundled package stays `403`); the marketplace's list
(`/marketplace/templates`, each entry's `here` naming only a package the workspace sees); the uploaded files' create,
upload, list, read and delete (`/files`); the triggers' list, read, firings, create, edit, delete, run now and a
webhook's new secret (`/triggers`); the MCP servers' list, names, read, preview, save, Composio save, refresh and delete
(`/settings/mcp-servers`); and `/capabilities`, `/health`, `/live` and `/openapi.json`. Every other route is `403 forbidden` with
`details.reason: "not_scoped"`, a sign-in's removal among them (removing a secret takes the owner's session), and so is
every other learning route: its writes (the reset `DELETE /agents/{id}/learning` among them) and its other reads. An agent's
package in a workspace reads the workspace's own MCP servers alone: a shared one is not the workspace's to read, so a
granted tool of one is blocked as a server saved nowhere. In it, an agent, run, imported template package or file of
another workspace (or of none)
answers the same `404` as an id no row has, and every list holds the workspace's rows alone, paged within them; bundled
template packages are every workspace's. What it makes is the workspace's: an agent (made or applied), an imported
package (its name is the workspace's own: another workspace imports the same name as its own package), a file. A run is its agent's workspace's,
whoever started it, so a run a request with no header starts on that agent is the workspace's too. A scoped inline
start records the workspace on the run and on the agent it makes. An `external` reference (source, kind and id) names
one agent across the server. If that agent belongs to another workspace or to none, the scoped start gets
`404 not_found` and writes no version or run. A run's `file_ids`
take the workspace's files alone: one out of it reads as no file. An `Idempotency-Key` is the workspace's own: the same
key in another workspace starts afresh. A trigger is its agent's workspace's: another's answers the same `404` as an id
no trigger has, and a new one naming another workspace's agent or run is refused in the words an unknown one gets. A
request in a workspace makes a schedule, a feed or a webhook that starts runs, with the launch hook set; any other
source or target, or no hook, is `422` and nothing is made. A webhook's signing secret is in its make's `201` alone, as
`signing_secret`: a replay under the same `Idempotency-Key`, a read and a list show none, and the key's record keeps
none. `POST /triggers/{id}/secret` in the workspace makes a new one and shows it once, and the old one signs nothing
from then on. The backend in front of the server decides who among its tenant's people is shown it, and keeps none. Its
edit (`PATCH /triggers/{id}`) takes any field, so a trigger is renamed, or its schedule, feed, caps or input changed,
without a delete and a new make (which would give a webhook a new URL and signing secret). A new source or target is
held to what a make takes here: a schedule, a feed or a webhook that starts runs of the workspace's own agent, with
the launch hook set (`422` under `source.kind` or `target.kind` otherwise, nothing changed), and another workspace's
agent or run is refused in the words an unknown one gets. Turned on, it must be one that may be on here (as above).
Its run now (`POST /triggers/{id}/fire`) is served only for a trigger that may be on here, so the firing goes to the
backend through the launch hook. Refusals of a trigger's make, edit or turn on in a workspace name no server setting:
they reach the tenant's people through the backend. A request with no header reads, imports, applies
and deletes the packages of no workspace alone: its import of a name a workspace holds is a package of its own, never
replacing that workspace's.

A workspace's MCP servers are its own, beside the install's shared ones (saved with no header). In it, the list and the
reads, saves, refreshes and deletes reach the workspace's servers alone: another workspace's server of a name answers the
same `404` as a name never saved, a save of that name makes the workspace's own and leaves the other's as it was, and a
shared server is not the workspace's to read, change or delete. `GET /settings/mcp-server-names` holds its own servers'
names and the shared ones', what its agents may grant; with no header, the shared ones alone. An agent of the workspace
reaches its own server of a name before the shared one, at its save and at each run's claim; one that reaches neither is
refused as a server never saved. A save in a workspace is of an address at the operator's MCP origins
(`AGENTRUN_API_ONLY_MCP_ORIGINS`), or, with `AGENTRUN_API_ONLY_WORKSPACE_MCP_PUBLIC_HTTPS=1`, a `per_run` one at any
public https origin (above): `per_run` (each run hands its own in `mcp_auth`), or `headers` or `bearer`, whose
credential is sealed in the workspace's own row and sent by its own agents' runs alone (a re-save that sends none keeps
it); or a per-run Composio save (`user_id: "per_run"`, no `auth_config_id`, else `422 not_allowed`) whose key the install
names (`api_key_env`). Anything else is the refused route's `404`, before anything is sent. A save or delete over a row
of its name that its token did not save is `403`, in the words every token write over a saved server gets: they name the
server and say the token did not save it. The token with no header still
writes no credential. One of a workspace's sealed servers at an origin taken off the list can't be used, as a token's
`per_run` one can't: a run already going when the list changes stops sending its credential at its next call, and its
preview or refresh by name is the refused route's `404`, nothing sent. A run started on a workspace's agent, by its
request or the token with no header, checks its `mcp_auth` against that workspace's servers. The owner's shared
servers still guard it: a workspace's save never stands on an auth config one of them stands on, and its run never binds
the owner's Composio user. A workspace's server is kept as `<workspace>/<name>`, its sealed credential bound to that row,
so a credential copied to another workspace's row does not open. A preview is of its own server by name, or of an address at the
operator's MCP origins (`AGENTRUN_API_ONLY_MCP_ORIGINS`), any other `404` before anything is sent. A sign-in
(`/oauth/start`) and the Composio triggers' routes stay unscoped.

A launch disk (`archil_disk` on a run's start) belongs to the first workspace whose run names it: the server keeps that
binding, once a disk Archil has passes its check and before the run is made, and every other caller that names it, a
run of another workspace or a request with no header, reads it as a disk Archil does not have (`422` at
`archil_disk.disk_id`, in those words, never naming the workspace that has it), before any run is made or mount
credential minted. A run's mount credential is minted on the whole disk, so two callers on one disk would reach each
other's folders, and one's delete of the disk would take the other's. Of two workspaces naming a disk at once, one binds
it. A request with no header has no workspace to bind: it names a disk no workspace has bound, as before, and binds
none. With placement or a regional key configured, a pane started without a header can also name the ready
workspace disk already selected through its agent. This does not bind a launch disk to a workspace.
A run in a workspace names no agent's own disk (`GET /agents/{id}/archil`) outside its workspace either, in the
same words; an agent's own disk binds nothing. A run that names its own workspace's disk
(`GET /v2/workspace/disk`) names no launch disk: it learns as a run on its agent's disk does, where a run on a launch
disk learns nothing. A server that does this says so, `features.workspace_disk_learns` in `GET /v2/capabilities` (true on an API-only server, the one that takes the workspace header).

"First" counts the runs that named the disk before the server kept its binding (a store from an earlier version), each
in its own workspace, else its agent's: a disk only one workspace's runs named is bound to that workspace at the next
start or claim that names it, and one only runs in no workspace named is no workspace's to bind. A disk runs of two
workspaces named, or of a workspace and of none, is refused to every caller: `422` at `archil_disk.disk_id`, reason
`disk_shared`, naming no workspace. Each claim of a run on a launch disk checks the binding again, so a run queued or
reopened on a disk another workspace holds fails at its claim, before any mount credential is minted.

By default a workspace cannot use a computer paired with the server. Naming one as a provider or place's box
returns `422` at `definition.computer` or `definition.place` on save. A previously saved agent is refused at start
(`409`) and a queued run at claim (`computer_unavailable`). The paired list and pairing stay with the operator.
A workspace's `GET /capabilities` counts no kind a paired computer alone offers.

For a single embedded device in one workspace, use the following setting. For independent pairings, see
[multiple reservations](#multiple-reservations-and-event-only-devices). Either
[pair the computer](#a-persons-own-computer) first or reserve a fresh id to enroll a board through the API-only
server. Set the same environment variable on the server and each runner before starting them, substituting the
workspace name and the paired or reserved id.

```sh
export AGENTRUN_EMBEDDED_GRANT='{"workspace":"org:one","computer":"cmp-abcdefghijkmnpqr"}'
```

When a runner runs in a separate process, give it `AGENTRUN_PUBLIC_URL` pointing to the server's HTTPS
address. This enables the paired-computer relay. The board will reconnect as a job takes and releases
its connection. An online board alone tells you only that the server has a connection.

Set the agent's `computer` to `{"kind":"embedded","provider":"cmp-abcdefghijkmnpqr"}` and
`definition.tool_settings.embedded.permission` to `"allow"`. A server denial overrides this grant. Only that paired driver
can reconnect to an API-only server with its own device token. An offline device can be saved but must connect
before the run starts. The run and agent must belong to the granted workspace. The grant cannot be used for
held computers. Invalid or absent settings grant nothing. Remove the pairing to block new starts and claims,
or unset the variable and restart both server and runners.

On voice-capable boards, a run can play a short WAV without shell or file tools. Upload the file
with the run at `mail.wav` or `input_files/mail.wav` and pass `voice_file: "mail.wav"` with
`wat` to `computer_wasm_run`. Use clip 3 once. The name must select exactly one input in those
locations. The file must be mono PCM16 at 8000 or 16000 Hz, no longer than two seconds or 66,000
bytes. The encoded audio and program share the 16 KiB limit. An invalid file stops the invocation
before sending a program. See the [computer package](../computer/README.md) for conversion and
a complete call. A simulated receipt confirms execution in the simulator only.

The backend can read the assignment with `GET /v2/embedded-device` on an API-only server. Send
`AgentRun-Workspace` and a bearer token whose id is listed in `AGENTRUN_WORKSPACE_TOKENS`. Omit
`AgentRun-Caller`. The response contains only `{"provider":"cmp-abcdefghijkmnpqr","online":true}`.
A fresh reservation returns 404. Once revoked, the same reservation still returns 404, with
`error.details.reason` set to `reservation_retired` and `error.details.provider` naming the retired id.
The operator must reserve a new id before another pairing.
`online` is true while this server has a live connection with an accepted driver handshake. An offline
board or a connection relayed to a separate runner returns `false`. A missing grant, another workspace,
or a missing, invalid or revoked pairing returns `404 not_found`.

To enroll a StackChan K151 on an API-only server, the operator generates a unique id for this enrollment
(`cmp-` followed by 16 random characters from `abcdefghijkmnpqrstuvwxyz23456789`) and configures the grant
above before issuing a code. Keep the backend routes private. The board needs only the exchange and WebSocket
routes over TLS.

1. The backend uses the same headers as the assignment read to send
   `POST /v2/embedded-device/pairings` with only `{"provider":"cmp-abcdefghijkmnpqr"}`.
   `201` returns `code` and `expires_at` (UTC). Show the code only to the person pairing the board.
   It expires after ten minutes, works once and replaces the previous code for that reservation.
2. The board sends `POST /v2/embedded-device/pair` with only `code`, `name` and its `hello` object.
   The code is the credential. Omit Authorization, cookies, workspace and caller headers. The board
   must report protocol `0.3`, kind `embedded`, OS `esp-idf`, architecture `xtensa`, maker `M5Stack`,
   model `StackChan K151`, only the `wasm` group and both `wasm.named` and `wasm.mic_event` enabled.
   `201` returns `computer` and `token` to the board alone. Never log codes or tokens. Wrong, expired,
   replaced or consumed codes return `404`. Operator pairing codes do not work here.
3. The board connects to `/v2/embedded-device/attach` with its bearer token and the
   `agentrun.computer.0.3` WebSocket subprotocol. It answers the same hello on each connection,
   including when reconnecting to reach a separate runner. A hosted machine token is refused.
4. To retire the board, the backend sends `DELETE /v2/embedded-device/cmp-abcdefghijkmnpqr` with
   its workspace headers. A successful `204` revokes the token and closes the live socket. Both issuance
   and removal require the exact expected provider. A stale provider returns `404`. Issuing a code for
   an already paired or revoked id returns `409`. Use a fresh id and update the grant for a new enrollment.

With the single grant and a launch hook, this same workspace backend can subscribe an assigned agent to a double clap.
Use `POST /v2/triggers` with a `start_run` target and the following source.

```json
{"kind":"device","computer":"cmp-abcdefghijkmnpqr","event":"board.double_clap"}
```

The agent must select the reserved board and allow its embedded tools. An administrator can create
the trigger disabled and enable it after confirming the intended run and budget. With either grant
format, a workspace member can pause the subscription with `{"enabled":false}`. Changing run limits
or resuming it requires the workspace backend. The API-only server refuses manual firing. A paired board can submit a double clap to
`POST /v2/embedded-device/events` with its bearer token and
`{"id":"0123456789abcdef0123456789abcdef","type":"board.double_clap","gap_ms":450,"peak":2000}`.
Never send samples. If delivery is uncertain, retry promptly with the same id. Outside its visible
history each trigger keeps up to 5,000 event keys from the past day, dropping the oldest first.
Once the key is gone, replaying a clap can start another job. A `202` acknowledges the report
without revealing any matching triggers. The signed launch hook identifies these starts with `source_kind: "device"`, with the payload
marked as untrusted. A deactivated trigger, a removed assignment or a revoked board cannot authorize
a fresh start from an earlier handoff.

#### Multiple reservations and event-only devices

For independent devices, use `AGENTRUN_EMBEDDED_GRANTS` **instead of** the single setting on the API-only
server and every runner. Each entry reserves a fresh computer id before enrollment. Here is one example.

```sh
export AGENTRUN_EMBEDDED_GRANTS='[{"workspace":"org:one","computer":"cmp-aaaaaaaaaaaaaaaa","profile":"thermometer.v1"},{"workspace":"org:one","computer":"cmp-bbbbbbbbbbbbbbbb","profile":"board.v1"}]'
```

Choose 1 to 16 exact records. A repeated computer id, duplicate key, invalid entry, unknown profile or setting
both variables disables all grants. Reserve a fresh, randomly generated id for each device. A change of workspace,
profile or grant format cannot transfer a pairing. Revoke before changing a reservation.

To show all reservations in one read, the API-only backend sends `GET /v2/embedded-device/reservations`
with the same workspace token and `AgentRun-Workspace` header as the assignment read. Omit
`AgentRun-Caller`, query parameters and the request body. The response uses `Cache-Control: no-store`
and lists only that workspace's reservations in grant order. The single legacy setting or a workspace
without grants returns 404. For the example above, a response could look like this.

```json
{"devices":[{"provider":"cmp-aaaaaaaaaaaaaaaa","profile":"thermometer.v1","status":"offline"},{"provider":"cmp-bbbbbbbbbbbbbbbb","profile":"board.v1","status":"unpaired"}]}
```

Offer pairing only for `unpaired`, which means no pairing exists even if a code is pending.
An eligible pairing is `online` after a confirmed handshake on this server and `offline` otherwise.
A revoked pairing for this exact reservation is `retired`. Any other existing pairing is
`unavailable`, including one whose workspace or profile changed.

Use the backend headers, issuance and retirement routes above for each provider. Read status with
`GET /v2/embedded-device?provider=cmp-aaaaaaaaaaaaaaaa`. Omitting the provider works only when that
workspace has one reservation. The same code exchange accepts the K151 hello above for `board.v1`
and this exact hello for `thermometer.v1`.

```json
{
  "protocol": "0.3", "version": "0.3.0", "kind": "embedded", "os": "esp-idf", "arch": "xtensa",
  "groups": ["events"], "device": {"maker": "Lab", "model": "Thermometer"},
  "features": {"events.temperature_f": true}
}
```

A thermometer bridge may instead report its own OS (`linux`, `macos`, `windows`) and architecture
(`x64`, `arm64`, `arm`, `ia32`). Keep the other fields unchanged. A sensor can report without a socket.
If connected, it must keep its profile. An events-only device cannot be an agent's computer.

With a launch hook configured, the workspace backend can create a subscription with `POST /v2/triggers`.
Set an appropriate budget and confirm the agent and threshold before enabling it with `PATCH /v2/triggers/{id}`.

```json
{
  "name": "Warm room", "enabled": false,
  "source": {
    "kind": "device", "computer": "cmp-aaaaaaaaaaaaaaaa", "event": "sensor.reading",
    "metric": "temperature", "unit": "F", "above": 85
  },
  "target": {
    "kind": "start_run", "agent_id": "monitor",
    "input": {"content": "Report the temperature."}, "max_cost_usd": 0.5
  }
}
```

For a clap, substitute `{"kind":"device","computer":"cmp-bbbbbbbbbbbbbbbb","event":"board.double_clap"}`
and send the existing clap report. Either source can start an agent without a computer. To use a board as
output, assign that device in the same workspace and explicitly allow its embedded tools. The source can
be a different device. Manual firing is unavailable. The normal signed launch hook and run limits apply.
Use the scoped backend token without a caller to start the handed firing. The API and runner recheck the
subscription, pairing and permissions before starting work.

The thermometer posts one report to `/v2/embedded-device/events` with its own bearer. Generate a new
16-byte lowercase hex id per reading. Replace `observed_at` with its actual Unix time in milliseconds.

```json
{"type":"sensor.reading","id":"0123456789abcdef0123456789abcdef","metric":"temperature","unit":"F","value":86.5,"observed_at":1700000000000}
```

Readings must be finite, at most 120 seconds old and at most 5 seconds ahead. For each subscription the first
reading sets the baseline. A later reading fires only when the previous reading was at or below `above`
(−100 to 250 inclusive) and the new one is higher than that threshold. At 85°F, the sequence
84, 85, 86, 87, 85, 86 fires on readings three and six. The baseline survives restarts. A disabled subscription
accepts no readings and starts over when enabled. Retry an uncertain report unchanged only while fresh.
A reading every 30 seconds stays below 5,000 keys per day, including non-crossings. Equal or earlier times
cannot move the baseline. A `202` returns `{"firings":[]}` or matching `{"key":"fir_…"}` entries.
A key identifies a firing. The launch hook and run history show whether a job actually started.

#### Workspace callers

A backend that serves many people on one server token names the person each request is for in the `AgentRun-Caller`
header, 1 to 128 letters, digits, `:`, `.`, `_`, `@` or `-`, an opaque name the server keeps on each run that request
starts and never checks against anything. A run's learning reads only the runs of the same person (Learning: Whose
runs a run learns from). The header is taken only on a request a server token opened (`400 bad_request` otherwise, or
when it is malformed), on any server; a server of an earlier build ignores it.

`GET /capabilities` says what this server does in `features.workspaces`: the header's name, `enforced` (true on an
API-only server alone), `required_for_tokens` (true when `AGENTRUN_WORKSPACE_TOKENS` names a token, so a request of that
token without the header is refused, not served every workspace's rows) and the operations a scoped request is served.
A proxy checks it before it forwards, on each instance: during a rolling deploy an instance of an earlier build ignores
the header and serves every row. The backend names the workspace itself: it overwrites, never passes through, an
`AgentRun-Workspace` header its own callers send.

Every answer to a request served in a workspace carries the `AgentRun-Workspace` response header, its value the
request's workspace exactly, whatever the answer: JSON, a timeline's event stream, a file's bytes, `HEAD`, an
idempotent replay, and errors too. No answer to a request without the header carries it, nor one refused before it is
served in its workspace (a malformed name, no server token, an operation outside the scoped routes).
`features.workspaces.echoed` is true where this holds, as `enforced` is, and absent on an earlier build. A proxy that
caches what `GET /capabilities` said can then check each answer instead of trusting the cache: once an instance says
`echoed`, an answer below 400 without the header, or naming another workspace, came from a server that did not keep the
request in its workspace (an earlier build reached during a rollback or a mixed-version deploy), so the proxy drops it
and asks the instance again.

`web_fetch` counts the new pages a run reads from one host, for the run and for its workspace's runs together. A backend
that starts its tenants' runs on agents of no workspace (its own, shared by every tenant) names the tenant in the
`AgentRun-Fetch-Group` header on the run's start (`POST /agents/{agent_id}/runs` or `POST /runs`), in a workspace's
form: the run's reads are then counted with the group's other runs, and with the runs of the workspace of that name,
under the one budget a workspace's runs share. A grouped run's refused read says "this account's runs together", a
workspace run's "this workspace's runs together". The group scopes nothing: the run is in no workspace for it, and is
read, listed and served as a run started without it. The header is taken on any server, only on a run's start that a
server token opened and that names no workspace (a workspace's runs are counted under the workspace); anywhere else, or
malformed, it is `400 bad_request` before the request is served, so a token in `AGENTRUN_WORKSPACE_TOKENS` cannot send
it. The run keeps it (`runs.fetch_group`, on Postgres migration 0040, which only adds a column). It is not part of an
`Idempotency-Key`'s request: a replay answers the first run, whatever group it names. `features.fetch_budget` in
`GET /capabilities` names the header and says `groups: true`; a server of an earlier build ignores the header and counts
the run alone, so a backend sends it only where the capability says so. Only a run in a process of its own is counted
with its group or workspace, by its runner (a run whose tools run in the server's own process is held to its own budget).

`agentrun-serve workspace-backfill FILE [--apply]` puts agents made before the backend sent the header in a workspace:
FILE is `{"<agent id>": "<workspace>"}`. It sets an agent with none, refuses one in another workspace and keeps it, and
without `--apply` writes nothing and prints what it would do. It never writes an agent the server owns: one whose
external source is among the server's own (`SERVER_SOURCES`, the shared agents behind its in-process starts, such as a
held computer's). Such an agent serves every workspace only while it is in none: one in none is skipped and stays
there, and one a workspace already holds is named, since the server's own starts answer 404 until its workspace is
cleared. Either exits 1, as a refused agent does. On SQLite it adds the workspace columns first when a server
of this build has not yet opened the store. A store behind this build (on Postgres, below migration 0040) is refused with
exit 2 and never migrated: start a server of this build once, then run it again.

Known limits:

- Agent ids are the server's, not a workspace's. `createAgent` with a `definition.id` another workspace holds is
  `409 agent_exists`, so a caller-picked id tells a tenant that some workspace has it. Ids the server makes (UUIDv7) never
  collide; a backend that lets its tenants pick ids prefixes them with the workspace.
- Run ids are the server's, not a workspace's. A run create with a `run_id` another workspace's run has is
  `409 run_exists`, so a caller-picked run id tells a tenant that some run has it. A UUIDv7 minted at the request carries
  74 random bits, so ids that tenants mint for themselves do not meet; a backend that takes a run id from its tenants
  mints it itself or refuses one it did not mint.
- Publisher trust is the server's. Once any workspace imports from a GitHub publisher with `trust_publisher`, every
  workspace imports from it without, and a dry run's `trusted: true` tells a workspace that some workspace trusted it.
- `workspace-backfill` maps agents alone. A template package imported before the backend sent the header stays in no
  workspace: no workspace sees it, and an agent made from it is not applied again in a workspace (its package reads as
  missing). Import it again with the header; a request with no header deletes the old one.
- Launch disks are not a workspace's. A disk no agent owns, one another workspace's run named at launch included, is
  served to a run in any workspace that names it. A backend that lets its tenants pick a launch disk keeps their disks
  apart itself; one that maps each tenant's disk at launch, and takes no disk from the caller, needs nothing more.
- On Postgres, migration 0033 builds its two indexes (`agents_by_workspace`, `runs_by_workspace`) inside the migrate
  transaction, which holds writes to `runs` and `agents` for the build: on a large `runs` table runners wait that long.
- On Postgres, migration 0036 (each imported package keyed by its workspace) is breaking for runners and raises the
  floor to 36: drain and stop the runners of earlier builds before this build's server starts, then start this build's
  runners. On SQLite the server's open re-keys the table in place at version 18, and runners are unaffected.
- On Postgres, migration 0037 changes no table and raises the runner floor to 37, so runners of earlier builds stop
  (they choose a run's model differently from what this server admits): drain and stop them before this build's server
  starts, then start this build's runners. One still running stops at its next lease renewal, naming the floor.

### Share host

`agentrun-serve --share-host` (or `AGENTRUN_SHARE_HOST=1`) is the server behind a public share link such as
`https://agentrun.ai/r/<id>`. It answers under `/r/` alone, so a site in front of it routes one path to it:

- `/r/<id>`: the share's page, the console's `share.html`, with its asset URLs under `/r/_assets/` and a CSP that loads
  nothing from another origin;
- `/r/<id>/bundle.json`: the bytes that were uploaded, exactly (`nosniff`, `X-Robots-Tag: noindex`);
- `POST /r/v2/shares`: stores a run's `agentrun.share/1` bundle (`GET /v2/runs/{id}/export`'s body) and answers
  `201 {id, url, sha256}`;
- `GET /r/v2/shares`: the caller's own shares and its quota; `DELETE /r/v2/shares/<id>`: deletes one;
- `GET /r/v2/health`: without a credential.

Every other address is `404 not_found`, answered before the request is read further: the console, `/v2`, MCP and
every run, agent, key, computer and trigger route. It starts no runner and has no owner, accounts or console session.
Its API takes one of its tokens (`AGENTRUN_TOKENS`, `id:secret` entries) as a Bearer header: the token's id owns the
shares it uploads.

An upload is checked in this order, and refused with nothing stored at the first failure: the token; its quota (100
shares a token, `403 forbidden` with `details.reason: share_quota`; shares never expire, and a delete makes room); the
body, at most 8 MiB of canonical JSON (`413` over it); the bundle's closed fields and the export's caps, each file's size
and digest, and the document's sha256 (`400`); then the scrubber in cut mode, with the values this host holds (its keys and
tokens), over the whole body and over each of its strings alone. A value the scrubber finds is refused unless the bundle
declares it restored: a `restored` record naming it exactly (its string's pointer, rule, start and end) and a kind the
host's own scrub says may be restored (label, personal, jev; never a key format, a held value or a dump, whatever the
record says). Each refusal is `422 input_invalid` with `details.reason` and counts by rule id, never a value:
`scrub_found` (a value no restore declares), `restored_unmatched` (a restored record naming no value the host finds: a
stale or edited bundle) or `scrub_failed` (the scrub failed or threw). The one record taken unchecked is a restore of
Jev's rule (Scrubber beta 3): the host never runs Jev, so it can't find that value, and the answer counts such records
in `restored_unchecked`; the value is still scrubbed by every other rule, and a hit there needs its own record.

The bounds on what one upload asks of the host: the body is at most 8 MiB (`413` past it, from its `Content-Length`
before a byte is read), the scrubber reads that body once whole, and then reads each distinct string alone, at most
50,000 of them (`SHARE_STRINGS`; `413` with `details.reason: share_strings` past it, before any scrub), which together
hold no more than the body. The host never repairs a bundle:
what it serves is what was uploaded and scanned. Shares are kept in `DIR/shares/<id>/` (`bundle.json` and `meta.json`,
`0600`). Only the token that made a share deletes it (`204`); its bytes go, and its page and bundle then answer `410`.

A share's URL is on `AGENTRUN_PUBLIC_URL`, never a request's Host header. A share host on an address other than
loopback refuses to start without it.

Not yet checked: the share page drawn in a real browser. Its HTML, CSP and every asset it references were fetched from a
real console build on a loopback share host; the page's own reads are covered by the console's unit tests.

Run one replica, with `DIR` on a persistent volume. The quota and the share index are kept by the one process (a
second replica would neither see the other's shares nor hold the quota), and a share lives only in `DIR`.

### Launch hook

For an install that hosts agents for other people, where the host decides who pays for each run and with which keys,
set `AGENTRUN_LAUNCH_HOOK_URL` to the host's address and `AGENTRUN_LAUNCH_HOOK_SECRET` to a Standard Webhooks secret
(`whsec_` and 32 random bytes in base64; it is one of the server's own secrets, never a run's). Each trigger firing that
would start a run (a schedule, a feed, a webhook, Composio, GitHub or email trigger, or Run now) is then POSTed to the
host, and this server starts no run for it:

```json
{ "firing_id": "fir_...", "trigger_id": "trg_...", "agent_id": "digest", "revision_id": "rev_...",
  "input": { "content": "Summarize yesterday's issues.\n\n(Started by the schedule ...)" },
  "fired_at": "2026-06-01T00:10:00Z", "max_cost_usd": 0.5 }
```

`max_cost_usd` is the trigger's cap, the most the firing's run may cost, so a host that pays for runs can check the
payer's balance against it before it starts one. The firing keeps the lowest cap any hand of it sent: a retry of the
hand sends the lower of that and the target's cap by then, and the run the host starts for the firing never runs past
it. A target lowered after the hand lowers the firing's cap; one raised after, even back to where it was, never raises
it. A `null` means the agent's default when the host starts the run: the target set no cap when the firing was
handed. A cap the target gains after that is sent on a retry, and the run takes it under the agent's default.

The POST carries `webhook-id` (the firing's id, the same if it is handed again), `webhook-timestamp` and
`webhook-signature` as [webhooks](#webhooks) do: check them with any Standard Webhooks library before reading the
body.

The host starts the run with `POST /v2/agents/{agent_id}/runs`, giving the input, its own `model_key`, `keys` and
`max_cost_usd`, and `"trigger_firing": { "trigger_id": ..., "firing_id": ... }` as it was sent, and answers 2xx within
10 s. That run is the firing's, as one this server started would be: it names the trigger and the firing, carries the
trigger's title and input origin, and the firing reads `started` with it, so the trigger's overlap check and
`max_active_runs` count it.

The run starts on the trigger's target as it stands when the host starts it, as the run this server would start for
the firing, except for its cap:

- Its cap is the lowest `max_cost_usd` the hook sent for the firing or the target's cap when the host starts it,
  whichever is lower, which the host's `max_cost_usd` may lower and never raise. A firing handed at 0.5 runs at 0.5 when
  the host sends 10, and at 0.2 when the host sends 0.2 or the target was lowered to 0.2 after the hand; a target raised
  after the hand still runs at 0.5, and a firing retried at 0.2 still runs at 0.2 after its target is set back to 0.5. A firing handed with `null` takes the agent's default when the host starts it, or the cap
  the target has gained since when that is lower, which the host's may lower the same way: on an agent with a $5
  default, the host's 500 runs at 5 and its 1 at 1, and a target capped at 2 after the hand runs at 2.
- Its effort is the target's when the target sets one, else the host's `effort`, else the agent's.
- It runs on the agent's current revision, holds no computer and gets a run id the server makes: `revision`, `hold`,
  `hold_minutes` or `run_id` in the host's body is refused with 422 `not_allowed`, naming the field.
- The rest of the host's body is taken as on any start: its `model_key`, `keys` and `mcp_auth` are sealed for the run.
- Its input is the host's, followed by the trigger's last completed result when its source hands one on (a schedule
  does), as a run this server starts for it is.

The host can start the run before it answers or after. A firing it answered 2xx with no run yet reads `sent` with
`start_by`, 10 minutes after that answer, takes that one start until then, and is refused with 422 `not_due` after.
The 10 minutes run from the answer, not from `fired_at`, so a firing that reaches the host late (a catch-up, one that
waited on `max_active_runs`, one handed again after a restart) gets the same time. The server never hands a `sent`
firing over again. Until its run starts or its `start_by` passes, it holds its trigger's room as a run in progress
would: with `max_active_runs`, a later firing waits for that room, and without it the overlap check skips a later
firing, naming the held one. Once `start_by` passes it holds nothing, and a waiting firing is handed. A start that
begins by `start_by` holds the room until its run is written: when `start_by` is less than a minute away, the server
moves it to a minute after the start began, before it writes the run. A start that fails without writing its run
moves `start_by` back, so failed starts never extend the window.

The firing is the run's key, so a second start for the same firing answers the same run, also while the first is
still writing it (202 with `idempotent-replayed: true`), and the request takes no
`Idempotency-Key` (422 with one). A firing that is neither due nor taken by its host (failed, skipped, or one of
another agent's triggers) is refused with 422. A due firing takes its start only while its trigger has room for it,
by the overlap check and `max_active_runs` the server applies before it hands a firing over: one waiting on its retry
whose place another firing's run has taken since is refused with 422 `not_due`, which says why. So is one whose place
another firing is taking: a firing whose hook has not answered yet, or whose host's start is being written, holds the
room as a run in progress until that is done.

A hook that does not take the firing is a failed try of it, as a refused run is, unless the host started its run by
then. The firing's `error.code` is `hook_failed`, and its `reason` names the cause: the status the host answered,
`timeout` (no answer in 10 s) or `unreachable` (no connection). No answer, no connection, a 5xx or a 429 leaves the
firing due with `retry_at`, tried again on the trigger's backoff under the same `webhook-id`; any other answer, a
redirect included (it is not followed), fails it at once. A firing counts once toward the trigger's failure streak,
when it fails, however many tries it took: 5 failed firings in a row turn the trigger off, and a firing that fails
sends `trigger.failed`. A firing its host was too busy to take is not counted. If the launch hook answers 429 on
the last try, the streak stays unchanged and the notice has `auto_paused: false`. A host whose start lands while its firing waits on a retry (it answered too late) has that run
made the firing's, `started`, while its trigger has room for it. A start that lands just as the server records the
hook's answer keeps the firing `started` with its run: the answer doesn't set it back to `sent`, fail it or count it.

A host that took a firing and will start no run for it releases it, so the trigger's room is free at once and not at
`start_by`: `POST /v2/triggers/{trigger_id}/firings/{firing_id}/release` with `error`, its words (1 to 500 characters),
and optionally `reason`, what ended its job.

- `failed`, or no `reason`: the firing is `failed` with the code `host_released`, counts toward the trigger's failure
  streak and sends `trigger.failed`.
- `cancelled`, when the job was cancelled and nothing failed: the firing is `skipped` with the code `cancelled`. No
  `trigger.failed` goes out, and the streak is neither added to nor reset.

Any other `reason` is refused with 422. The first release stands: another one, with either reason, answers the firing as
it is. A firing whose run started is refused with 422 `not_due`, which names the run.

A firing the server's stop cuts short stays due and is handed again at the next start, under the same `webhook-id`.

A trigger message goes to the host too, and this server delivers none itself: a `message_run` target's firing, and
each later event of a webhook conversation (the events after the one that started its run). The POST is signed the
same way and carries `kind: "message"`, which a start never does:

```json
{ "kind": "message", "firing_id": "fir_...", "trigger_id": "trg_...", "agent_id": "support", "run_id": "019...",
  "conversation": "T01:C02:1733300000.000100",
  "input": { "content": "\n\n<trigger-payload source=\"webhook\" untrusted>\nAnd the rollback?\n</trigger-payload>..." },
  "fired_at": "2026-06-01T00:10:00Z" }
```

`run_id` is the run the target or the conversation names, `conversation` the conversation's key (`null` for a
`message_run` firing), and `input` what the run would be told. The host delivers it with
`POST /v2/runs/{run_id}/messages`, its `content` the input's, and `"trigger_firing": { "trigger_id": ..., "firing_id": ... }`
as it was sent. The message is the trigger's, as one this server would send: its origin is the trigger's, never the
host's key, it waits within the trigger's bound, and a conversation's event steers the run, answers its question or
opens a completed run again. The firing is the message's key: a second delivery writes nothing and answers the same
`message_id` (`idempotent-replayed: true`), the request takes no `Idempotency-Key`, `said` or `learn`, and a firing not
handed for that run is refused with 422 `not_due`. The host can deliver it before it answers or after: a 2xx records
the firing `sent` to `run_id` with a `start_by` 10 minutes on, until which it takes that one delivery. A 429, a 5xx or
no answer is a failed try, as for a start. Any other answer is final: the firing is `skipped`, its `reason` the `code`
of the host's JSON answer (`{"code": "blocked"}`), else `hook_failed` and the status. A host that does not know
`kind: "message"` answers 4xx (`unknown_kind`, say), so the event is skipped and never delivered past it.

Only the host delivers one: `trigger_firing` on a message is taken from a request a server token (`AGENTRUN_TOKENS`)
opened that names no person (no `AgentRun-Caller`). A key made in the console, a console or owner session, or a server
token sent with `AgentRun-Caller` is refused with 403 `forbidden` at `trigger_firing`, and nothing is written. (A host's
RunCreate with `trigger_firing` may still name the person it starts the run for.) A firing handed as `kind: "message"`
starts no run: RunCreate given it is 422 `not_due`.

A team (`AGENTRUN_RUN_TEAMS=1`) goes to the host too, with `team`, which the server writes from its own row and no request
can set. A lead's start of a worker carries `team: { "lead": <the lead's run>, "name": <the worker's> }`, and a message to
a worker the same with `from`, `"lead"` or the name of the worker that wrote it. Its `input` is the writer's words as they
are: the host marks them as another agent's before it delivers them. The host decides on each start and message. Its final
no ends that one, and the lead is told that something didn't start or arrive and reads the answer's `code` and `message` in
its list of the team. `{"code": "run_asks"}` on a message means that its run waits on its person: the same firing is handed
again after a minute, then after as long as it has waited, a quarter of an hour at most. Once a person stopped the lead, a start or message the host still holds is refused with 422 `not_due`.

A run's own wake (`AGENTRUN_RUN_WAKES=1`) is handed the same way, with `made_by_run: true`, which the server writes from
its own row and no request can set. All of a run's wakes that are due are one message, under the first one's firing. A
`firing_id` stands for one message for good: until it is delivered, the host is asked about it again with the same body,
less a wake a person removed or whose own time is over, and a wake that comes due since goes with the next one. A host
that delivers what it was first handed tells of such a wake too. The host may answer about the wake itself, read before the status:

- 2xx: taken. Not delivered 10 minutes later, the same `firing_id` is handed again. With `"open": true`, the host's turn
  for it is still open, and it is asked again after `retry_after_s`.
- 2xx with `"maybe_missed": true`: the run heard it, or nobody can say. The firing is `skipped` in those words.
- `{"code": "...", "wake": "keep", "retry_after_s": 900}`: not taken now. The same firing is handed again after that time,
  no try and no failure counted.
- `"wake": "unrun"`: the turn the host made for it is over and never ran. That `firing_id` is refused from then on (422
  `not_due`), and the wake is fired again under a new one, `retry_after_s` later, 10 seconds when none is named.
- `"wake": "rest"` or `"wake": "end"`: no more tries. The triggers this message tells of are off and show the `code`; no
  failure is counted. A wake that came due since is handed next.
- `"wake": "rest"` with `"tries_spent": true`: no more tries of this message, and its wakes stay on: a repeating one's
  next time, or a pull request's next event, is handed as a first try, with no earlier firing named. The run says it missed
  one (`wake_missed`). A wake whose time before was out of tries too is turned off once nothing has reached its run for
  seven days.

`retry_after_s` counts as 10 seconds at least and an hour at most, 5 minutes when `keep` or `open` names none. A wake can
be delivered all this time, also while the host is asked again. Whatever the host says, it is dropped seven days after it
came due, or a day after its own last time when that is sooner. An answer without any of these is read as for any
trigger's message, and they mean nothing in the answer to any other trigger's firing. A new `firing_id` names the newest
three before it in `earlier_firing_ids`, oldest first. A wake never lands in a turn under way: its delivery is refused
with 409 `not_continuable`, `details.reason` `run_working`, no failure is counted, and it is fired again under a new
`firing_id` once that turn is over. On a server without `AGENTRUN_RUN_WAKES` it is refused with `wakes_off` and stays
as it was: the same firing goes in once the setting is on, while its time lasts.

A wake the server set itself, the run's goal still open, has `goal` beside `made_by_run`: `messages`, the person's messages it
repeats, each `{ message_id, text }` with the id its `202` answered (`null` for the run's first input), and `before_stop`,
those written before a person's stop, left out when there are none. Each text stands word for word in `input.content`, in
that order, `before_stop` first, with nothing but the server's fixed sentences before and between them. What comes after the
last is the server's note and is to be read as words from outside. A message too long to repeat is in neither.

A conversation's events reach the host in order: its next event is handed only once the one before it was answered,
2xx or final. While an earlier event waits on its retry (the host answered 429 or 5xx), the next one waits behind it,
`due` with a reason that says so, and goes once the earlier one is `sent` or `skipped`; a restart keeps that order.
Another conversation's events are not held by it. The hook is called for one firing of a trigger at a time, starts and
messages alike, so a host that holds its answer holds that trigger's next hand.

Under `max_active_runs`, a message the host took for a run that has ended holds the trigger's room until it is
delivered or its `start_by` passes, as a start it took does: its delivery opens that run again.

The start prints the hook's origin, never its path or the secret. The hook is `https`: a firing's input can carry a
person's data, and the signature proves who sent it, not that no one else read it, so plain `http` is taken only for
127.0.0.0/8, `::1` or `localhost`. One of the two set without the other, a URL that is not https (or http to this
machine) or holds a user or password, or a secret that is not a `whsec_` one of 24 bytes or more stops the start, in
words.

`GET /v2/capabilities` says whether the hook is set, as `features.launch_hook` (`true` or `false`), so a backend can
check it before it relies on its host deciding. A server that serves the run API only (`AGENTRUN_API_ONLY=1`) and has
no hook hands its host nothing: no trigger firing, no workspace's repository scan, which starts its run here, and
nothing its agents learn, none of which is kept ([below](#what-an-agent-learns-on-an-api-only-server)). Its start says
so once, in one line at error level that names each (`event=launch_hook_off level=error
off=trigger_firings,workspace_scans,learning`) and the two settings to set. A server that is not API-only prints no
such line.

#### What an agent learns, on an API-only server

On an [API-only](#api-only) server the same host judges what an agent [learns](#learning) before it is kept, and again
before a run is given it, over the same hook, URL and secret. Three kinds of POST go to it, `kind` in the signed body (a
body with no `kind` is a firing):

```json
{ "kind": "learning_correction", "event_id": "lrn_...", "agent_id": "digest", "run_id": "run_...", "round": 1,
  "correction": { "line": "- Use metric units.\n", "file": "- Always cite sources.\n- Use metric units.\n" } }
{ "kind": "learning_workflow", "event_id": "lrn_...", "agent_id": "digest", "run_id": "run_...", "round": 1,
  "workflow": { "name": "answer", "workflow": "{ \"v\": 2, ... }", "readme": "---\nname: answer\n...",
                "description": "Answers a support ticket" } }
{ "kind": "learning_served", "event_id": "srv_...", "agent_id": "digest", "run_id": "run_...",
  "labels": { "job": "job_123" },
  "items": [ { "id": "corrections", "kind": "corrections", "text": "- Always cite sources.\n- Use metric units." },
             { "id": "workflow:answer", "kind": "workflow", "name": "answer", "description": "Answers a support ticket",
               "workflow": "{ \"v\": 2, ... }" } ] }
```

- `learning_correction`: `file` is `corrections.md` as it would be saved with the run's new line (`line`): every later
  run reads all of it. Asked inside the save; a save another write beat asks again over the newer file.
- `learning_workflow`: a draft its run's compile turn wrote, once it passed every other check, as it would be committed.
  `description` is its README's, the line a run's `learned_workflow` tool will show the model.
- `learning_served`: what a run of a learning agent is about to be given, asked at each claim of the run, before the
  model sees any of it: its `# Learned` corrections as its prompt would hold them (`corrections`), and each learned
  workflow its `learned_workflow` tool would run (`workflow:<name>`), a champion's text in place of a revision not
  promoted, and, for an agent whose `learning.draft_after` is under its `serve_after`, an unchecked first draft with
  `"draft": true` (the agent may call it; nothing runs it first until its check promotes it). One ask holds every item, at most 256. It covers what was kept before the host judged learning, and what
  the host would judge otherwise now.

`event_id` is the message's `webhook-id`. The host answers 2xx with `{"verdict": "keep"}` or
`{"verdict": "refuse", "category": "..."}` (lower case, digits and `_`; any other category is left out). Any other
answer, none within 10 s, or no hook at all keeps nothing of what was asked: a refused or unjudged correction is left
out of its run's merge (a draft beside it still lands), and a refused or unjudged draft is never committed, and its
compile turn asks the model nothing more (it is the compile's failed attempt). The run itself stands: it ended before
its learning was asked about. The run's learning says why, with the rule `host_refused` or `host_unjudged`.

A `learning_served` ask is answered 2xx with `{"verdicts": [{"id": "corrections", "verdict": "keep"}, {"id":
"workflow:answer", "verdict": "refuse"}]}`. The run is given only the items answered `keep`. An item answered `refuse`
is withheld as `refused`; one the answer leaves out, and every item on any other answer or none within 10 s, as
`unjudged`. The run is never held: it runs without what was withheld, and the model is told nothing of it. Withheld
corrections leave the run's `# Learned` section empty; a withheld workflow is off the tool, is not served first and is
not asked to be revised, at the claim (`first_choice.reason` `withheld` when it would have been) or in the run's
end-of-run turn, so none of its text reaches the run's model; a replay run of it is refused. Main's held revision of a
workflow, which no claim asks about (the tool runs its champion, or nothing when it has none), is put to the host in an
ask of its own, one `workflow:<name>` item, before the end-of-run revise turn would show it; not kept, the revise is
not asked.
`GET /runs/{id}/learning` lists `withheld` (`[{ "item", "why" }]`), and `learned_chars` is 0 when the corrections were.
This ask goes only from an API-only server with a hook (its `learning_judge` row `{ judged, relay }` both true); a
server that is not API-only, or one with no hook, or a run that learns nothing or has nothing learned to give, asks
nothing and is given what it was before.

The secret stays the server's: a runner beside the server asks it in its process, and a runner apart writes the ask to
the store (`learning_ask:<event_id>`), which the server sends and answers within the same 10 s. A server that is not
API-only asks nothing.

An API-only server with no hook says so twice: its start's `launch_hook_off` line names `learning` among what goes
undecided, and `GET /v2/capabilities`' `learning` answers `kept: false`, `judged_by: "host"` and
`not_kept: "no_launch_hook"`, so a console can say nothing is learned instead of showing an empty learning tab. With
the hook set it answers `kept: true, judged_by: "host"`; a server that is not API-only answers
`kept: true, judged_by: null`. An older server sends none of the three.

#### A run's tool calls a quota checks

A run's tool quota (RunCreate `tool_quotas[i]`) with `check: true` puts each call it covers to the same host, over the
same hook, on any server with one (`capabilities.features.tool_quota_check`; a server with no hook refuses `check` with
422):

```json
{ "kind": "tool_check", "event_id": "chk_...", "agent_id": "outreach", "run_id": "run_...",
  "labels": { "job": "job_123" }, "tool": "email_send",
  "arguments": { "to": ["ana@example.com"], "subject": "Our call", "text": "..." } }
```

`tool` is the settings key the call is asked as (`email_send`, `mcp:<server>/<tool>`), and `labels` the run's as its
start gave them: the host's own names for whose run it is. `arguments` are the call's as the model made it, except that
a string the tool's own input schema marks as encoded bytes (a `contentEncoding`, or a `format` of `byte`, `binary`,
`base64` or `data-url`) is decoded and sent as the text it holds. A whole email (a mail API's `raw` MIME message) is sent
as its headers, their encoded words decoded, and each part's text, decoded from its transfer encoding and charset; text
(UTF-8, or UTF-16 with its byte order mark) is sent as text. Only binary, such as an attached PDF or an image, is sent as
`[N bytes of encoded content, left out of the check]`, with what stands beside it (the file's name and type, or a MIME
part's headers) as it is. The decision is the bytes', not a declared type's, and no field's name is read. A string that
is not clean base64 and does not decode to text is sent as it is.

The call's own text counts in full against the 256 KiB a check takes: every unmarked field, a message's headers and its
inline parts, and the notes. Its text attachments share only the room that leaves. A text attachment is a MIME part
attached as a file (it gives a filename, or says `Content-Disposition: attachment`) whose body is text, such as a CSV, or
a marked field whose text is no message. Each is sent whole when there is room. Otherwise the room is shared out
fairly, smallest first, so a small file beside a large one is read whole. One that does not fit is sent from its start
and ends in `[N more bytes of the text attachment <name>, not checked]`, where `<name>` is the part's filename or the
field's JSON Pointer. So a mail with a 300 KB report attached is checked on the report's first rows and its own text;
text past that in the attachment is not.

The call is asked about once it would run, after the quota's `most` and after its `ask` and the person's approval,
so the host never hears of a call that does not run. A replay-safe call run again after a crash is asked about again
before it reruns, a rerun a person approves too. The host answers 2xx with `{"verdict": "allow"}`, or
`{"verdict": "refuse", "message": "..."}`, whose message (on one line, at most 500 characters) is what the model reads
in the refusal. Any other answer, or none within 10 s, refuses the call as unchecked, in words that say it may be
retried. A refused call is never sent and frees its slot under `most`. A call whose own text is over 256 KiB as JSON
is refused unchecked. Calls made at once are checked at once. A workflow run's node can't wait on the
host, so its call of a checked tool is refused, as for any quota.

#### Strict command grants

For a hosted deployment, set `AGENTRUN_COMMAND_GRANTS=strict` on **every runner**, including the server if it runs
claims itself. Restart the runners and drain earlier claims before relying on this setting. A process already running
can keep anything it received. A start, message or agent definition cannot override this runner setting.

With strict grants, the runner adds neither the operator's GitHub installation token nor the run's 1Password service
account token to bash, background processes, computer shell operations or pane commands. Commands alone never trigger
a GitHub token request. They get no automatic git credential helper or App identity. Shell commands that rely on
`gh`, authenticated git or `op` need a different source of access.

The runner can still use the operator token for trusted workspace repository operations, including a pane's checkout.
It still attempts to revoke each token at claim release. It uses the [run's 1Password token](#a-runs-own-token) to
resolve MCP references and named pane grants. An explicit `agentrun-secret exec` grant discloses the requested
value to the command, even for a name such as `GH_TOKEN`. Grant only values that the program may read and copy.
This setting leaves credentials provided by an image or stored in a workspace untouched.

Unset `AGENTRUN_COMMAND_GRANTS` or set it to `legacy` to restore the default command behavior described below.
Any other value withholds both automatic grants. A bash policy still withholds both in either mode.
The `github_operator` and `run_onepassword` capabilities describe which launch fields the server accepts.
The runner that takes the claim determines whether commands receive the tokens.

#### A run's GitHub token from its operator

With the default [command grants](#strict-command-grants), a hosting operator that holds its users' GitHub App
connections can give a run a GitHub installation token for its shell, so `git push` and `gh` work in the agent's own
commands. The operator mints the token. This server holds no App key for it and hands the operator no compute provider key.

1. **Capability.** `GET /v2/capabilities` answers `features.github_operator: true` on a server with a launch hook
   (`AGENTRUN_LAUNCH_HOOK_URL` and a usable `AGENTRUN_LAUNCH_HOOK_SECRET`), and `false` on one without.
2. **Opt in at the start.** `POST /v2/agents/{id}/runs` and `POST /v2/runs` take `"github": "operator"`. Any other value
   is refused with 422 `not_an_option`, and the field on a server without a launch hook with 422 `not_allowed`. The run
   keeps it for every later turn and claim (continuations, a claim taken again, a replacement computer), and its read
   shows it. It is a plain field: it counts toward the request's `Idempotency-Key` fingerprint.
3. **The ask.** Before a shell command of such a run, when the run holds no token or its token has under 30 minutes
   left, the server POSTs to the hook, signed as every hook ask is, and waits at most 10 s:

   ```json
   { "kind": "github_token", "event_id": "8b0c5f8e-...", "run_id": "run_...", "agent_id": "builder",
     "labels": { "job": "job_123" } }
   ```

   `webhook-id` is the `event_id`, a new UUID per ask. A runner apart from the server asks through it (as a learning
   judge's ask goes), so the hook's secret never leaves the server; the answer crosses the store sealed under the
   server's seal key. Commands that start together share one ask.
4. **The answer.** `200 {"token": "...", "expires_at": "<ISO-8601>"}` gives the run that token. Anything else gives it
   none: `200 {"unavailable": "<code>"}`, any other status or body, no answer in 10 s, or a token with 30 minutes or less
   to go. The command then runs without GitHub's variables, and the run asks again no sooner than 60 s later. Neither
   the token nor the answer's body is ever written to the model's context, the timeline, a trace, a log, the labels or
   an error message.
5. **Each command's environment.** The command, and no file, is given:
   - `GH_TOKEN=<token>`, `GH_PROMPT_DISABLED=1` and `GIT_TERMINAL_PROMPT=0`;
   - two git config entries through `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`, appended after
     any entries the command already has: `credential.https://github.com.helper` set empty (which drops every helper an
     image or a config file set for that host), then the same key set to
     `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$GH_TOKEN"; }; f`;
   - `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL`, naming the GitHub App the
     token belongs to: `<slug>[bot]` and `<bot user id>+<slug>[bot]@users.noreply.github.com`. They win over git's config
     and `git -c`; one the command's environment already sets is kept (one set only in the computer's image is not).
     `git commit --amend` keeps the amended commit's author and `git commit --author` names its own, as git does (the
     committer stays the App). The App is asked of GitHub (GraphQL `viewer`, at most 3 s) and kept for the claim; when
     GitHub does not say, or names no bot, it is asked once more, and a second failure logs one line and sets no
     identity until the run's next token, which asks again. Neither Claude Code nor Codex is told to add a co-author line.

   This holds for the native bash tool and the `exec` of a host tool, a CLI harness's shell, a pane's tool commands
   (pi's and Claude Code's, through the pane bridge; Codex's, through the runner's relay to its exec server, and a
   person's own `!command` in a Codex pane), Archil's serverless exec and a computer's `process.start` and `exec.run`
   (computerd puts a call's environment over the image's). In a Codex pane the variables are added to each
   `process/start` on its way from Codex to the exec server, after any keys the command asked for with
   `agentrun-secret`, so Codex, its rollout and the TUI never see them, and what each command prints reaches them cut of
   the token. A computer with no shell gets nothing. A kept or
   persistent computer, and a persistent workspace disk, keep nothing of it: the token is never written to the agent's
   command line, a file, `/etc/agentrun/image.env`, the run's disk, `$HOME`, `/tmp`, a repository's `.git/config` or a
   remote URL. One exception is how Archil's serverless exec takes an environment: as every variable of such an exec
   always has, the token travels in Archil's exec request and sits in the arguments of the exec's own wrapper
   (`env -i -- NAME=value`) inside that exec's one-off container while the command runs.
6. **Held and revoked.** Each token joins the runner's redactor (and the run's journal cut) before any command is handed
   it, and the server's secret list while it is live. When the claim lets the run go, the runner revokes every token
   it was handed, best effort (`DELETE https://api.github.com/installation/token` with `Authorization: token <token>`).
   So hand each run a token of its own: a token shared between runs stops working when the first of them is let go.
7. **A pane's repository, in a workspace.** EXPERIMENTAL (`AGENTRUN_EXPERIMENTAL_CODEX_TUI=1`). A pane run that names a
   repository (its start's `repo`, or its agent's one) has the server clone it, push its branches (the agentrun MCP tool
   `push_branch`) and open its pull requests (`open_pull_request`). Those use the server's GitHub App, which a run in a
   workspace is never given: the App is the server operator's, not a workspace's. A workspace's pane run started with
   `github: "operator"` uses its operator token for them instead, on the server's side alone. The clone's and the push's
   git read it from their stdin, the pull request sends it in its `Authorization` header, and nothing of it goes to the
   pane's CLI process, argv, a file or the workspace. With default grants, a pane using the tool bridge (today
   pi, Claude Code and agy) has each command handed the token in its own environment, as a headless run's commands are
   (items 1 to 6). A Codex pane's commands don't run through the bridge: each is handed the token on its way to Codex's
   exec server instead, and Codex's own process holds none. Where the region runs
   no command on its own, the clone runs in a sandbox the claim starts from the run's own computer, and that sandbox's
   git is handed the token for the clone. It is the same token the run's commands would be handed, held and revoked the
   same way: once, when the claim lets the run go, not after each use. Its permissions are whatever the hook's host
   minted. What the server does with it stays narrow: the run's one repository, a push never to the repository's default
   branch, and a pull request only from a branch the pane pushed. The server looks up mirror generations only after
   the run gets a token. A pane's clone borrows the workspace's mirror only after a successful fetch with that token.
   Without a token or after a failed fetch, the clone skips all generations and goes directly to GitHub. On
   Archil, a mirror fetch already sent runs on to its own deadline after the pane ends (Archil's exec can't be stopped
   once sent), but its token is revoked when the claim lets the run go. The revoke stops the fetch's new requests to
   GitHub, not a transfer already authenticated, which may finish after it; a fetch cut short updates no ref, and the
   next keep removes what it left half written. On Archil the token also rides in the exec's line, which holds at most
   1024 bytes: an operator token past about 750 characters doesn't fit, and its clone and mirror keep are refused, never
   staged on the disk. A checkout made without a mirror is partial (`blob:none`): history it lacks is fetched only by a
   command that holds a credential. A repository a run clones, with an operator
   token or otherwise, and its mirror are readable by every pane on that workspace's disk, so put a private repository
   only in a workspace whose members may read it. A workspace's pane run without `github: "operator"`, or one whose hook
   gives no token, clones only a public repository, and its pushes and pull requests are refused in words that say why.

**Security model.** With default grants the agent's own commands can read `$GH_TOKEN`. The runner cuts it from their
output. On a computer mounted with `hidepid=2`, another user's processes cannot read a
command's environment. AgentRun writes the token nowhere, and every token is revoked at the claim's release. A command
that prints its environment (`env`) puts the token in its output: that output reaches the model, the timeline and the
journal cut of it, but a copy the output leaves on a disk (Archil's exec spills a command's output to files it deletes
once read; a background process's log) is not cut, and holds a token that stops working at the release.

**Limits.**

- A background process (`process.start`) keeps the token it started with: one that runs past that token's expiry, or
  past its claim (a park that keeps the computer revokes the claim's tokens), loses GitHub access. Start it again to
  give it a fresh token.
- A background process, a computer's shell op and a Codex pane's command are given their entries counted from the
  call's own environment, not the image's: an image that sets its own `GIT_CONFIG_COUNT` has its first two entries
  replaced for those calls.
- A token the run never takes (one whose answer arrived after its 10 s bound, or one that is not token-shaped) is not
  revoked by AgentRun; it lapses at its expiry.
- A run under a bash policy (`tool_settings.bash.policy`, today only `read-only`) is handed no token: the read-only
  policy turns git's network transports off, and a policy is never loosened.
- With default grants, a Codex pane's command that names a 1Password key `GH_TOKEN` with `agentrun-secret` gets
  the operator's token in that variable instead, as a pi or Claude Code pane's does.

#### A run on a computer that exists already

A run can work on a sandbox that you made, in place of one this server makes. You keep the sandbox and pay for it, and
you alone start, pause and delete it. The agent works on the sandbox's own disk, in a folder you name. This server never
starts, wakes, pauses or deletes it.

Today that is an [Archil](#computers) sandbox, in the account this server has a key for.

**Turn it on.** Set both of these where the server starts:

1. A launch hook: `AGENTRUN_LAUNCH_HOOK_URL` and `AGENTRUN_LAUNCH_HOOK_SECRET`. Its host is asked for a sandbox that
   does not run.
2. `AGENTRUN_EXISTING_COMPUTER_TOKENS`: the ids of the server tokens (the ids in `AGENTRUN_TOKENS`) that may name a
   sandbox, separated by commas. Unset or empty, none may. This server opens the sandbox with its own key at the
   provider, so list only a token whose holder may work on every sandbox of that account. The server does not start on an
   id that no token has.

`GET /v2/capabilities` then answers `features.existing_computer: true`. It also needs the provider's key, and every
runner on a release that knows the field.

**Prepare the sandbox.** A run is refused one that is not ready for it, in words that say what to change:

- Its outbound network rule is "deny everything".
- The folder is there, and the user the agent's commands run as (2510) may write in it.
- It has no name or labels of this server's own making.

[A sandbox somebody else made](../computer/README.md#a-sandbox-somebody-else-made) has each check in full.

**Start the run** with a token you listed:

```json
POST /v2/agents/builder/runs
{ "input": { "content": "Fix the failing test." },
  "computer": { "kind": "sandbox", "provider": "archil", "existing": "<the sandbox's id>", "folder": "/work/repo" },
  "labels": { "job": "job_123" } }
```

| Answer | When |
|---|---|
| 403 `forbidden`, `details.reason` `listed_token_only` | The credential is not a server token you listed. |
| 422 `input_invalid` | This server has no launch hook, or the run asks for something it can't have there. `error.fields` names each. |
| 503 `unavailable` | A runner of an earlier release is still up. Nothing was written: send it again. |

The start does not open the sandbox. The run's first turn does.

**The agent.** It runs on the `pi` harness, and has a sandbox for its own `computer`, or none. That sandbox is not
started. These it can't have, and a start says so:

- The tools `browser`, `web_save`, `pdf_pages`, `fal`, `calendar_events`, `team`, `wake`, `learned_workflow` and those
  that begin with `email_`. One that the server gives every agent, such as `browser`, is left out instead, and the run's
  record says why. `codemode` and `grep` are not offered: the agent searches in its shell.
- `repo`, `github`, `egress`, `hold`, `pane`, `media_program`, and a 1Password token of its own.
- [Learning](#learning). Such a run neither reads what its agent learned nor adds to it.

`web_search`, `web_fetch` and MCP tools run on this server, not in the sandbox, so its closed network does not hold them.
To keep them out of one run, deny each at its start:
`"tool_settings": {"web_search": {"permission": "deny"}, "web_fetch": {"permission": "deny"}}`.

**Where things are on the sandbox.**

| Folder | What is in it |
|---|---|
| The one you named | The agent's work. Its shell starts there. This server puts nothing of its own in it. |
| `/tmp/agentrun-<run id>` | The run's own files: `inputs/`, `outputs/`, its skills, its commands' logs and `TMPDIR`. |

- After each turn, what is in `outputs/` is copied into the run's files, the smallest first: at most 200 files, 64 MB each
  and 256 MB for the whole run, in 45 seconds. `folder_sync_failed` on the run names what was left out, and why. The end
  of the turn waits for this copy. The runner's log has a line for each: `step=computer.copy_out`, with `ms`, `files`,
  `bytes` and `left`, the number of files left out.
- The run's own folder stays on the sandbox when the run ends. Delete it when you no longer need it.
- Commands get `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`, a UTF-8 locale and none of this
  server's variables.

**When the sandbox does not run.** At the start of a turn, and whenever the connection breaks, the server reads the
sandbox's state first. If it does not run, the server POSTs to the launch hook, signed as every hook ask is
(`user-agent: agentrun-serve-computer-needed/1`), and waits at most 10 s:

```json
{ "kind": "computer_needed", "event_id": "2d0f6c1e-...", "agent_id": "builder", "run_id": "run_...",
  "labels": { "job": "job_123" }, "provider": "archil", "computer_id": "<the sandbox's id>", "state": "paused" }
```

`state` is `paused`, `stopped`, `starting`, `failed` or `gone`. Nothing else is in the body: no prompt, no tool answer, no key.

| Your answer | What the run does |
|---|---|
| `200 {"verdict": "ready"}` | Reads the state again and opens the sandbox. |
| `200 {"verdict": "waiting"}`, any other answer, or none | Asks again 15 s later. |
| `200 {"verdict": "gone"}` | Fails. |
| `422 {"code": "unknown_kind"}` | Fails: this host takes no such request. |

It asks for 10 minutes. A run that did not get its sandbox by then fails with `computer_unavailable`, in words that name
the state. Cancel the run to stop the wait at once.

**When you may pause it.** The sandbox is the run's until the run ends, but the run works on it only while a turn goes on.
When a turn ends, or the run waits for a person, the runner closes its connection and sends nothing more. The next turn
opens the sandbox again, and asks you for it if you paused it. Do not pause it during a turn.

1. **Hear that a turn is over.** Set the [webhook](#webhooks). `run.ended` says that the run ended, and
   `run.needs_input` that it waits for a person. No webhook says that a turn began.
2. **Read the run before you pause.** `GET /v2/runs/{id}` says it in `status` and in `computer`:

   | The read | What to do |
   |---|---|
   | `status` is `queued`, or it is `running` and `computer.in_use` is `false` | A turn is about to start, or has just ended. Leave it, and read again. |
   | `computer.in_use` is `true`, and `computer.answered_at` is less than 90 seconds old | A turn is at work. Leave it. |
   | `computer.in_use` is `true`, and `answered_at` is older or absent | The turn waits for the sandbox, or lost it. Your own check decides. Older than 5 minutes: nobody is on it. |
   | `computer.in_use` is `false`, and `status` is `input_required`, `completed`, `failed` or `cancelled` | Nobody is on it. You may pause it. |

   `answered_at` is when the sandbox last answered the runner, written every 30 s or so. A runner that died reads `false`
   once its claim has run out.
3. **A turn can start between your read and your pause.** Its next call then fails, and it asks you for the sandbox. The
   call that was cut is not sent twice: the agent is told that it was cut.

Archil wakes a paused sandbox for any new command. The server reads the state before it sends one, but a pause in that
instant can be undone.

**Background commands** run on after a turn, also after a run that failed or was cancelled. They end when the run's next
turn, or another run, takes the sandbox; the agent of the next turn is told which of its own ended. A pause freezes them.

**One run at a time.** Another run that names the sandbox while this one has not ended fails with `computer_unavailable`.
Start it, or continue it, once this one has ended. A run whose `status` is `input_required` has not ended, one that you
stopped included: cancel it to free the sandbox.

**Continue the run** with a message, as any run. It goes on in the same sandbox and folder, also on another version of its
agent. A run that failed with `computer_unavailable` because it could not have its sandbox takes a message too, unlike
any other failed run.

**Who may drive it.** Any server token may message the run, raise its cap or resume it, listed or not. Every other
credential, a person's included, may read the run, stop it, cancel it and answer an approval without a note, and is
refused the rest with `409`. A trigger's firing starts no such run, and messages one only where the launch hook's host
delivers it, with a server token. Nobody can call the sandbox, take it over or watch it through this server
(`POST /v2/runs/{id}/computer/call` is `409 computer_not_live`). This server puts the sandbox's id in no read, event,
export or webhook.

#### A run's model login from its host

A host that supplies a model login (a person's own Claude, ChatGPT or OpenCode Go plan) starts a run with `model_access` (a server
token's start alone; `features.model_login` says where it is taken). `model_access.provider` says whose login it is, and
with it the run's one harness and its models; `features.model_login_providers` lists the ones taken here now:

| `provider` | Harness | Model | The token goes to |
|---|---|---|---|
| `claude` | `claude-agent` | Anthropic's own Claude models | the run's Claude Code CLI |
| `chatgpt` | `codex` | the agent's `chatgpt/<model id>` | the run's own model proxy, never Codex (item 11) |
| `opencode` | `opencode` | the agent's `opencode-go/<model id>` | the run's own model proxy, never OpenCode (item 12) |

Any other harness is refused with `model_access_harness`, any other model with `model_access_model`. The items below hold
for each; where one names Claude Code or Anthropic, item 11 says what a ChatGPT login does instead, and item 12 what an
OpenCode Go login does.

The run's model requests then go to Anthropic, OpenAI or OpenCode Go on a login token the host hands for that run, never
on a model key of this server's. This server keeps no credential for it: each token is asked of the launch hook at the
moment the run needs it, sealed by the host to a key pair that only the run's own process holds.
The server, the store's relay and the runner carry ciphertext alone.

1. **Where.** Only on a runner whose runs are each a user of their own (`run_isolation` `uid`). Each runner says so in the
   store, and a server with no runner of its own (`--no-runner`) goes by that: it refuses the start while a live runner
   runs its runs as one user (422 `model_login_isolation`) or has not said (503, one of an earlier build, or one that is
   starting). While none is there the run queues, as any run does. The runner checks again at its claim. The run's own process
   (its worker) makes a new X25519 key pair at each claim and keeps the private key in memory, never on disk or in an
   argument. A claim anywhere else is refused (`claim-refused`, cause `refused`), and one on a server with no launch
   hook is refused with cause `harness_signin` and code `model_login_no_host`.
2. **The ask.** Before the run's Claude Code CLI starts, and again after Anthropic refused the token it holds, the
   runner POSTs to the hook, signed as every hook ask is (`user-agent: agentrun-serve-model-login/1`), and waits at most
   10 s:

   ```json
   { "kind": "model_login", "event_id": "6f1c2a8e-...", "run_id": "run_...", "epoch": 3, "turn": 2,
     "provider": "claude", "connection_id": "<model_access.connection_id>", "generation": 7,
     "worker_public_key": "<43 base64url characters>", "refused_fingerprint": "sha256:<64 hex>" }
   ```

   `webhook-id` is the `event_id`, a new UUID per ask. `epoch` is the claim's (it grows at each claim of the run);
   `turn` is the turn the claim works; `connection_id` and `generation` are the run's `model_access`. `refused_fingerprint`
   is present only on the ask after a refusal: `sha256:` and the hex SHA-256 of the refused token's UTF-8 bytes, so the
   host can tell which token was refused without being sent it. A runner apart from the server asks through it, so the
   hook's secret never leaves the server.

   Before it asks the host, and again before it hands the answer on, the server checks the ask against its own records:
   the claim that asks still holds the run, the run is on that connection and generation, and the worker key is
   the first one that claim asked with. An ask from a runner that lost its claim, for a run that ended, or with a second
   key in one claim is refused (`model_login_unanswered`, the reason in its words); so is one the server can't check. A
   run whose runner restarted is a new claim: it asks with a new key and gets its login. This is a consistency check. It
   does not stop a runner that is itself compromised, because runners share the server's store, where those records are.
3. **The answer.** `200 {"envelope": {...}, "expires_at": "<RFC 3339, UTC>"}` hands the run its token (item 4).
   `200 {"error": "<code>"}` refuses it, with a code of the host's (lower case, digits and `_`, at most 64; for example
   `connection_unknown`, `connection_revoked`, `generation_stale`, `not_allowed`, `renewal_failed`, `unavailable`).
   A host that does not know the kind answers `422 {"code": "unknown_kind"}`, read as a refusal of its own.
4. **The envelope** (version 1; Node's `crypto` and Python's `cryptography` both have every primitive):
   - The host makes a new X25519 key pair for each answer: `epk` is its raw 32-byte public key.
   - `shared = X25519(host private key, worker_public_key)` (the worker's key decoded from base64url, 32 bytes). An
     all-zero `shared` is refused.
   - `key = HKDF-SHA256(ikm = shared, salt = epk || worker_public_key (64 raw bytes), info = "agentrun model_login
     envelope v1", length = 32)`.
   - `ciphertext = AES-256-GCM(key, nonce, plaintext = the token's UTF-8 bytes, aad = the binding's UTF-8 bytes)`, the
     16-byte tag after the ciphertext; `nonce` is 12 random bytes.
   - The binding is these lines, joined by `\n` with none after the last; each value as the ask wrote it, and
     `expires_at` exactly as the answer writes it:

     ```text
     agentrun-model-login/1
     event_id=<event_id>
     run_id=<run_id>
     epoch=<epoch>
     turn=<turn>
     provider=<provider>
     connection_id=<connection_id>
     generation=<generation>
     worker_public_key=<worker_public_key>
     expires_at=<expires_at>
     ```

   - On the wire: `{"v": 1, "epk": "...", "nonce": "...", "ciphertext": "..."}`, each value base64url (RFC 4648
     section 5) with no padding.

   `packages/serve/test/fixtures/model-login-envelope.json` holds a vector to check an implementation with: fixed keys and
   nonce, the binding's text, the shared secret, the derived key, the envelope they make, and bindings and a key it must
   not open under.
5. **Fail closed.** The turn ends, before its CLI starts or mid-turn, on a typed code. The code is the first words of
   the run's error, with cause `harness_signin`, or `pending.reason` where it stops the turn alone (below). It ends
   when: the server has no launch hook (`model_login_no_host`); the host does not know the kind
   (`model_login_host_unsupported`); it refused (`model_login_refused`, with its code); it gave no answer in 10 s,
   another status, an answer not in its shape, or one the server did not seal for this ask on its way through the store
   (`model_login_unanswered`); the envelope does not open, because it was sealed for another run, claim, turn,
   connection, generation or key, or was changed on its way (`model_login_unopened`); `expires_at` is past or within a
   minute (`model_login_expired`), or more than 90 days away on an OpenCode Go login (`model_login_expiry_too_far`);
   what opened is not a token in its shape (`model_login_malformed`); or the host
   answered with the very token that was refused, or with a new one that was refused too (`model_login_token_refused`).
   Three more say that Anthropic refused the request and not the token. The host is asked for no new token:
   - `model_login_plan_limit`: a limit of the plan is reached. `pending.plan_limit` says which (`limit`) and when it
     resets (`resets_at`), each when Anthropic said it. The turn ends at the first refusal: nothing is tried again and
     nothing waits for the reset. An ordinary 429, which names no plan limit, is tried again as before.
   - `model_login_forbidden`: HTTP 403. The login may not make the request, or its plan does not include the model. The
     answer does not say which, so the code does not guess.
   - `model_login_model_unavailable`: HTTP 404 for the model. There is no such model, or this login has no access to it.

   **Two of these stop the turn and not the run**: `model_login_plan_limit` and `model_login_token_refused`. Waiting, or
   signing in again on the same connection, mends them. The run keeps asking for the `generation` it is on until a message
   names a newer one ("A newer sign-in" below). The run reads `input_required` and `idle`, as after a person's stop, and its runner and computer are let
   go. It has no `error`: `pending` is `{"kind": "stopped", "reason": "<the code>", "message": "..."}`, with
   `plan_limit` for a reached limit. A person's stop has no `reason`. The `run.needs_input` webhook carries
   `pending.kind` and `pending.reason`. A message starts the next turn on the kept conversation, and a tool call that
   ended is not run again. A message sent while the limit still holds stops the same way. The stopped turn's usage is
   final while the run waits, and `completed_turn` names the turn for `follow_up_after`. Every other code fails the run,
   and a failed run takes no message.

   `GET /runs/{id}` says where the plan stands under `plan_limit`, whether or not the run failed: `limit`, `status`
   (`allowed`, `allowed_warning` or `rejected`), `used_percent` (0 to 100) and `resets_at`. Only `status` is always
   there. Anthropic mostly sends the percent only near a limit, so no `used_percent` means unknown, not zero. It is
   written as a turn ends, so it is as old as the run's last turn, and it names no account.
   A run never falls back to a key or this machine's own Claude Code login, and never runs on none. Only its host can
   move it to a key, by asking for it (item 8).
6. **Held.** The worker hands the token to the run's Claude Code CLI in its environment (`CLAUDE_CODE_OAUTH_TOKEN`),
   never in the run's start environment or an argument, and holds it in its own redactors, so the run's native journal
   is cut of it. The runner holds no key that opens an envelope and puts nothing of one in its redactor. The runner
   never renews a token itself. The token goes when the claim is let go, with the worker's process.
   - **No model key beside it.** The worker is handed none of this server's model keys: not one from the environment or
     saved in Settings, nor a saved gateway's key, nor this server's own ChatGPT sign-in. It has its tools' keys, as any
     run does. The key of the page check stays with the runner, which makes the check.
   - **Between turns.** Each turn starts a new CLI, and the worker asks for a new token first when the one it holds has
     under a minute left.
   - **During a turn.** When Anthropic answers a request with HTTP 401, the worker ends that CLI, asks the host once with
     the refused token's fingerprint, and goes on with the same turn in a new CLI on the new token. The host must then
     hand another token. A turn can do this as often as its tokens expire, as long as the model answered on each one.
     If the 401 comes while the worker already asks for a new token (the old one near its end), the host was not told of
     it. If it then answers with the refused token again, the worker asks once more, with the fingerprint.
     A tool call that ran is not run again, and each answer is counted once. No other status does this: a 402, 403, 429
     or 529 ends the turn (item 5 has the codes) or is tried again on the same token.
7. **Scripts.** The worker holds the token, so no `codemode` script runs in it: on a runner without
   `AGENTRUN_SCRIPT_JAIL=required`, a script in either language is refused in words the model reads, nothing is run, and
   the run goes on with its other tools. With the setting required, scripts run jailed, as any run's do.
8. **Moving to a model key.** A host can continue a run on a key of its own, for example when the plan's limit is reached
   and the person would rather pay than wait (`features.model_login_move`):

   ```sh
   curl -sX POST "$AGENTRUN_BASE_URL/runs/$RUN_ID/messages" -H "authorization: Bearer $AGENTRUN_API_KEY" \
     -H "content-type: application/json" -H "idempotency-key: $KEY" \
     -d '{"content": "Go on.", "model_access": {"kind": "model_key"}, "model_key": "<a model key>"}'
   ```

   It is the same run: its conversation, files and Claude model stay. From this message's turn on it is a run on a key
   like any other. The host is asked for no login again, a runner that restarts included; the web tools rank as the
   agent and the server say; and the cap and the cost count what the key spends. The login's turns stay at zero. Later
   messages take a `model_key` as on any run, with no `model_access`.
   - **Who and when.** A server token alone (403 `model_access_server_token`), once and in this direction only (a ChatGPT
     login's run may go back: item 11), between turns: a run that waits for a message or is done. One whose turn has not ended answers 412, a failed or cancelled
     one 409. `follow_up_after` and `expected_turn_id` work with it.
   - **The key is checked first.** The run's model must go through the model gateway at `AGENT_MODEL_BASE_URL`, and the
     gateway must list the model to this key (`GET /v1/models`). A key it refuses, or lists other models to, is 422
     `model_access_key_model` at `model_key`, and nothing is written. A list that can't be read refuses nothing.
   - **A retry.** Under the same `Idempotency-Key` it answers as the first did. A second move is 409 with
     `details.reason` `model_access_moved`.
   - **Who paid.** `GET /runs/{id}` has `model_payer`: `{"now": "host_login"}`, or once moved `{"now": "model_key",
     "moved": {"after_turn", "message_id", "at"}}`. Every turn up to and with `after_turn` (its `completed_turn`) ran on
     the login. The usage lines of those turns have `billing` `plan` and `usd` 0.

9. **A newer sign-in.** When the person signed in again and the host holds the connection at a higher `generation`, a
   message moves the run to it (`features.model_login_generation`):

   ```sh
   curl -sX POST "$AGENTRUN_BASE_URL/runs/$RUN_ID/messages" -H "authorization: Bearer $AGENTRUN_API_KEY" \
     -H "content-type: application/json" -H "idempotency-key: $KEY" \
     -d '{"content": "Go on.", "model_access": {"kind": "host_login", "provider": "claude",
          "connection_id": "<the connection it is on>", "generation": 8}}'
   ```

   It is the same run: its conversation, files and usage so far stay. From this message's turn on the host is asked for
   this generation alone. It may happen as often as the person signs in again, and nothing else changes a run's
   generation: not a retry, a restarted runner or a refusal.
   - **Who and when.** As for a move to a model key: a server token, a run that waits for a message or is done, and the
     same answers otherwise (403, 412, 409).
   - **What is refused**, with nothing written: another connection or provider (422 `model_access_connection`), a
     generation that is the run's own or lower (422 `model_access_generation`), a `model_key` beside it (422
     `model_access_model_key`), and a run that already moved to a model key (409 `model_access_moved`; a ChatGPT login's
     run goes back to its login instead: item 11).
   - **Send it first.** The host must send the new generation with the first message to each run after a new sign-in. A
     turn whose generation the host refuses fails the run (`model_login_refused`), and a failed run takes no message.

10. **Network.** `AGENTRUN_LOGIN_EGRESS=required` (Linux) holds the network of the run's Claude Code CLI to
   `api.anthropic.com:443` (Codex on a ChatGPT login: item 11; OpenCode on an OpenCode Go login: item 12). Unset or `off`
   (the default) leaves the CLI on the runner's network. Set it on every runner and on the server; any other value is
   refused as one that can't be held.
   - **How.** The CLI starts in the network-only jail (`agentrun-jail`, the binary scripts run in;
     `AGENTRUN_SCRIPT_JAIL_PATH` names another). The kernel lets it open TCP to one loopback port and nothing else: no
     other host, no UDP, so no DNS. That port is a forwarder in the run's own process, on a key made for that CLI alone.
     It takes a connection only from the CLI's process, only for that host, and only to a public address. It opens no TLS
     and sees no token. A new CLI (a new turn, a restart, a refused token) gets a new jail, forwarder and key.
   - **Needs.** Landlock's network rules (ABI 4, Linux 6.7) and a runner that is not root. A runner that can't hold the
     network never starts the CLI on the forwarder alone, or on the open network: it refuses such a run at its claim
     (`claim-refused`, cause `refused`, code `model_login_egress`).
   - **At the start.** `features.model_login` is false, and a start with `model_access` is `503 unavailable` with
     `details.reason` `model_login_egress`, while a runner that claims says it can't hold the network, or while the
     server is set `required` and a runner that claims has not said that it does. A runner of an earlier build, or one
     without the setting, never says so: move the runners first, then set the server.
   - **While queued.** A start the server took under `required` keeps that on the run, so each runner that claims it holds
     the CLI's network or refuses the run, whatever its own setting. A runner of a build before the setting can't read
     such a run's launch and fails the claim.
   - **During a turn.** The CLI's own retries can't pass a refusal, so the turn ends with `model_login_egress` as the
     first word of the run's error (cause `harness_error`) when the forwarder's key is used by another process, the CLI
     asks for another host, the name resolves to an address that is not public, or the forwarder ends. A caller without
     the key, or of another user, is refused and the turn goes on.
   - **At a newer sign-in** (item 9), and on any later message to a run its login stopped, the network stays held: the
     run keeps it, whatever the server is set to by then. While it can't be held, `features.model_login_generation` is
     false too, and the message that names a newer sign-in is refused as a start is, with nothing written.
   - **After a move to a model key** (item 8). The run no longer holds the login, so its next turn starts a new CLI on
     the runner's network, as every run on a key does, `required` or not. A runner that can't hold the network takes that
     turn too, and `features.model_login_move` stays true there while `features.model_login` is false.
   - **Not used.** The runner's own outbound proxy (`HTTPS_PROXY`): the forwarder connects to Anthropic directly, as the
     CLI does with the setting off.

   What it does not hold is in [docs/multi-tenant-runners.md](../../docs/multi-tenant-runners.md#what-is-not-covered).

11. **A ChatGPT login.** The ask, the binding and the envelope carry `provider` `chatgpt`, and the sealed token is an
   OpenAI access token. The server needs no ChatGPT sign-in of its own; where it has one, or a model key or gateway, such
   a run uses none of them.
   - **Held.** The token stays in the worker, whose model proxy puts it on each request it sends to OpenAI. Codex gets the
     proxy's address and a key for that session alone, so the token is in no environment, configuration, argument or file
     of its own. Usage lines say `billing: "plan"` and carry no price.
   - **During a turn.** The proxy asks the host for a new token before a request when the one it holds has under a minute
     left, and once with the refused token's fingerprint when OpenAI answers HTTP 401. It sends the same request again on
     the new token, and Codex runs on without a restart. A new token refused too ends the turn with
     `model_login_token_refused`; a host that refuses or doesn't answer ends it with that item 5 code.
   - **Refusals.** The three codes of item 5 that are not about the token read OpenAI's answer: a used-up plan is
     `model_login_plan_limit`, HTTP 403 (an account whose plan can't be used here, for one) is `model_login_forbidden`, and
     a 400 or 404 that refuses the model is `model_login_model_unavailable`. OpenAI's own words are not kept. A limit
     reached after the answer began to stream counts too: Codex is sent this server's words in place of OpenAI's error
     event, which may name the person, and keeps what was said before it. `pending.plan_limit`
     has `resets_at` only when OpenAI's answer gives the time. The run's own `plan_limit` is written by such a refusal
     alone, as OpenAI's other answers don't say where the plan stands: it stays after a later turn that went well.
   - **To a model key and back.** The move of item 8 takes the run to OpenAI's model of the same id
     (`chatgpt/gpt-6.1-sol` goes on as `openai/gpt-6.1-sol`), through the model gateway the key is for. The message of item 9 takes it back to its login: the same connection, at the generation it left
     or a later one. A run may move as often as its host asks, and only when it asks. `model_payer` then has `moves`,
     oldest first:

     ```json
     {"now": "host_login", "moves": [
       {"to": "model_key", "after_turn": "...", "message_id": "...", "at": "..."},
       {"to": "host_login", "after_turn": "...", "message_id": "...", "at": "..."}]}
     ```

     Each turn's usage lines say who paid: `billing` `plan` at `usd` 0 on the login, the key's cost on a key. A run back on
     its login holds no key any more, so a later move to a key sends one again.
   - **Reasoning.** Codex sends the model's reasoning back with each request, sealed by OpenAI for the account that paid
     for it. After a move, requests leave out what was sealed for the other payer. The messages, tool calls and results all
     stay, and so does the run's journal.
   - **Network.** `AGENTRUN_LOGIN_EGRESS=required` (item 10) holds Codex too, in the same jail and with the same needs.
     - Codex and everything it starts can open TCP to one loopback port and nothing else. That port is the run's own
       model proxy, so there is no forwarder: OpenAI's hosts are out of Codex's reach as any other host is.
     - The run's tools work as before, as none goes through Codex's network. MCP servers, the computer and AgentRun's web
       tools are called by the run's own process, which Codex asks over its pipe. Codex's own web search runs at OpenAI,
       inside the model request.
     - A runner says for each login whether its jail holds it. While one can't hold Codex, or the server is set `required`
       and a runner has not said that it does, `features.model_login_providers` leaves `chatgpt` out, and a start or a
       move onto the login is `503 unavailable` with `details.reason` `model_login_egress`. A runner that can't hold it
       refuses the run at its claim, and a jail that fails later ends the turn with `model_login_egress`. Codex never
       starts without the jail.
     - After a move to a model key, Codex is on the runner's network, as on every run on a key.

12. **An OpenCode Go login.** The ask, the binding and the envelope carry `provider` `opencode`, and the sealed token is a
   person's own [OpenCode Go](https://opencode.ai/docs/console/go/) API key. The server needs no key of its own; where it
   has one, or a model gateway, such a run uses none of them.
   - **What the host must do.** OpenCode Go gives no short-lived token, so the run's own process holds a long-lived key while
     it works. Three limits keep a leak small. AgentRun can check only the last, so the first two are the host's, checked
     where the person connects the key and before it is sealed for a run:
     1. *A personal key only.* Take a key that belongs to the person who starts the run, never an organization's or a
        shared one.
     2. *Model use only.* Take a key that can make model requests and nothing else: not one that manages the account, its
        keys or its billing.
     3. *An end within 90 days.* `expires_at` is the key's own end. The run's process refuses an answer whose `expires_at`
        is more than 90 days away by its clock (`model_login_expiry_too_far`), or that has none
        (`model_login_unanswered`), and never uses that key. AgentRun can't ask OpenCode when a key ends: a host that
        writes another time than the key's own defeats this limit.

     When the person disconnects, revoke the key at OpenCode. A run that holds it stops at its next request.
   - **On.** Only where this server runs OpenCode. A server with a launch hook offers it only where
     `AGENTRUN_SERVE_HARNESSES` names `opencode`, on the server and on each runner; an API-only one also needs it in its
     image ([OpenCode on an API-only server](#opencode-on-an-api-only-server)). Anywhere else
     `features.model_login_providers` leaves `opencode` out.
   - **Models.** Those Go serves over its Responses API, as `opencode-go/<model id>`; `opencode-go/glm-5.3` where the
     agent names none. Another is refused with `model_access_model`, which lists them.
   - **Held.** The key stays in the worker, whose model proxy puts it on each request to OpenCode Go. OpenCode gets the
     proxy's address and a key for that session alone, so the login's key is in no environment, configuration, argument or
     file of its own. Usage lines say `billing: "plan"` and carry no price.
   - **During a turn.** As a ChatGPT login (item 11): one ask before a request when the key has under a minute left, and
     one with the refused key's fingerprint when Go answers HTTP 401, after which the same request goes again.
   - **Refusals.** A reached limit is `model_login_plan_limit`, with `pending.plan_limit` read from Go's usage endpoint,
     and HTTP 403 is `model_login_forbidden`. OpenCode's own words are not kept.
   - **The person's balance.** Go can pay past the plan's limit from the person's balance, where they turned that on. The
     turn stops with `model_login_plan_limit` at the first answer that says the balance paid it, so at most one answer a
     turn is paid that way. `byok`, the person's own key at another provider, spends their money there and stops nothing.
   - **No move to a model key.** The message of item 8 is refused with `model_access_key_model`: no route here takes a Go
     model on a key. The message of item 9, to a newer sign-in, works as on the others.
   - **Network.** `AGENTRUN_LOGIN_EGRESS=required` (item 10) holds OpenCode and what it starts in the same jail. They can
     open TCP to two loopback ports and nothing else: the run's model proxy, and the server of the run's tools in the same
     process. OpenCode listens on one port, which only the run's own process can reach. Beyond item 10's needs, this one
     needs Linux x64, a kernel built with `CONFIG_TCP_MD5SIG`, and an `agentrun-jail` of this release. Each runner says
     apart whether it holds OpenCode. One that can't refuses the run, as for Codex. No run on such a login starts OpenCode
     outside the jail. The server's own check of its install is outside it, at the server's start and again if the binary
     changes: once the binary's sha256 matched, it runs `--version`, with no key and nothing of a run.

#### A sealed model login kept on the workspace's disk

EXPERIMENTAL. A host can keep the login behind each connection on the workspace's own disk (`POST /v2/workspace/disk`),
one sealed object per connection, where `features.model_login_store` is true (this server keeps workspace disks):

```sh
curl -sX PUT "$AGENTRUN_BASE_URL/workspace/disk/model-logins/conn-0001" -H "authorization: Bearer $AGENTRUN_API_KEY" \
  -H "content-type: application/octet-stream" --data-binary @login.sealed
```

- **Calls.** `PUT` replaces the object whole and answers `{connection_id, version, size_bytes}`; `GET` answers the bytes
  as they were sent; `DELETE` is 204 whether or not one was there. `{connection_id}` is the id a run's `model_access`
  names. `version` is the bytes' SHA-256, also the `ETag`. `If-Match` on a `PUT` or `DELETE` refuses another version
  (`412 precondition_failed`, `details.version` the one there). It is read and applied in turn within one server process;
  two processes writing one connection at once can both pass it, so a host with several writers keeps its own lease.
- **Size.** 1 byte to 64 KiB (`limits.sealed_model_login_max_bytes`); over it is `413 payload_too_large`.
- **Who.** The server's own token, sent for no person (no `AgentRun-Caller`). A key made in the console, a signed-in page
  and a token sent for a person are `403 forbidden` with `details.reason` `model_login_store_server_token`.
- **Where.** `.model-logins/` at the disk's root. The disk's file routes, its MCP tools and a pane's `desk_write` refuse
  that folder for every verb, and no list names it.
- **Send ciphertext alone.** A run's mount token reaches the whole disk,
  and a runner holds the disk's account key, so it can overwrite, delete or put back an older one. Seal the login under a
  key this server never holds. Name the workspace, the person, the provider, the connection, its generation and its
  version in the seal's authenticated data, and check them against your own record when you open it. This server keeps the
  bytes, never opens them and never hands them to a run: a run's token comes from the hook above.

#### A run on an edited agent

A run stays on the version of its agent it was started on. The hook's host can let it go on with another
(`features.messages.revision`): a message with `revision`, the version's id, to a run that has completed.

```sh
curl -sX POST "$AGENTRUN_BASE_URL/runs/$RUN_ID/messages" -H "authorization: Bearer $AGENTRUN_API_KEY" \
  -H "content-type: application/json" -H "idempotency-key: $KEY" \
  -d '{"content": "Go on.", "revision": "<revision id>"}'
```

- **What stays, what changes.** The run keeps its id, conversation, folder, spend and cap. From this message's turn on it
  has the version's model, instructions, tools and skills. `effort` beside it picks the reasoning effort; without it the
  version's own holds. The cap is never the version's: a run without one stays without.
- **What the agent is told.** Where its instructions or tools changed, its instructions say so, and that it reads its
  notes before it goes on. On Pi and Claude Code the conversation goes on; Codex starts a new one, given the conversation
  so far as a note.
- **Who and when.** A server token that names no person (403 otherwise), between two turns: any other run is 412
  `mode_not_expected`. With `trigger_firing` it is that firing's message, and a wake that finds its run at work is 409
  `run_working` and comes again after that turn.
- **Credentials.** `mcp_auth`, `keys` and `onepassword_token` are the run's whole: one left out leaves the run with none.
  A `model_key` left out is kept.
- **Learning.** A run that began without it stays without it, whatever the version says. On a version that does not learn,
  a run's learning ends, unless its start asked for it.
- **What is refused.** Before anything is written, with a `details.reason`: `revision_unknown` (422), and as 409
  `revision_harness`, `revision_computer`, `revision_repo`, `revision_run_kind` and `revision_run_state`. The API
  reference says when each is given. A run on its host's model login stays on its version.
- **Afterwards.** `GET /runs/{id}` has the new `revision` and `agent_version`, and `revision_moves` lists each move.

## Uploads

A run's input files. Send one in one call, its bytes the body and its path in the query:

```sh
curl -s "$AGENTRUN_BASE_URL/files?path=plan.md" -H "authorization: Bearer $AGENTRUN_API_KEY" --data-binary @plan.md
```

It answers `201` with the file, `ready`, under `file`: its `file_id`, `size_bytes` (the body's length) and `sha256`
(the body's own).
Its `content_type` is the query's `content_type`, else the request's own type when it names one (not
`application/octet-stream`, not curl's `application/x-www-form-urlencoded`), else its path's extension's, as a run's files
are served (`plan.md` is `text/markdown; charset=utf-8`), else `application/octet-stream`. A `sha256` in the query is
checked against the bytes (`422 input_invalid` when they differ). A multipart form (`curl -F`) is `415`: send the bytes
themselves. Without `path` a body that is not JSON is `422` at `path`, saying how to call. `Idempotency-Key` replays the
first file for the same bytes.

Or, as the contract has it, in two calls: `POST /v2/files` with the JSON `{path, size_bytes, content_type?, sha256?}`
reserves the file, `pending`, and answers where to send its bytes, `upload.url`; `PUT` them there as the raw body, any
content type. Their length must be `size_bytes` and their SHA-256 the `sha256` given (`422 input_invalid` at that
field), and then the file is `ready`. `upload.url` is a path from the server's root, `/v2/files/{id}`: send it to the
server's address (`curl -X PUT --data-binary @plan.md "${AGENTRUN_BASE_URL%/v2}$url"`), not after the `/v2` base, where a
`404` says so. With no `content_type` the reservation's type is its path's extension's.

Either way the bytes are streamed to disk, never held whole, so `max_body_bytes` does not apply; a file is at most
`limits.max_upload_bytes`, 50 MiB (`413`). The same bytes sent again change nothing; other bytes are a `422`.
`GET /v2/files` lists the server's uploads, pending and ready, newest first (`limit`, `cursor`), `GET /v2/files/{id}` reads
one's record, and `DELETE /v2/files/{id}` removes it and its bytes (`204`): these three are this server's own
(`x-agentrun-serve: "files/1"`).

A backend in front of the server reads a ready file's bytes at `GET /v2/files/{id}/content` with a server token
(`AGENTRUN_TOKENS`), to check the files a run names before it admits the run (`capabilities.features.files.content`).
The answer is `application/octet-stream`, streamed and never past the file's `size_bytes` (its Content-Length); the file
is read as `GET /v2/files/{id}` reads it, a request's workspace's own alone, and a pending, unknown or other workspace's
file is `404`. A key made in the console, the console's session and a server token sent for a person (`AgentRun-Caller`)
are `403` there: the host's own token alone reads the bytes. It is not an operation of the served document: no client
calls it, and a proxy serving the document's operations never hands it on.

A message to a run can bring files too (`file_ids` in `POST /v2/runs/{id}/messages`), copied to `inputs/<message_id>/`
before the agent reads it. Off unless the server starts with `AGENTRUN_MESSAGE_FILES=1` (`features.messages.files` in
`GET /v2/capabilities`): such a message is then `501 unsupported_here`, and nothing is written.

A question can ask where the person is instead of words (experimental). With `AGENTRUN_DEVICE_ANSWERS=location` the
agent's question tool takes `wants: "location"` on a question without options, and `features.device_answers` lists the
kinds. The question's row and the run's `pending` carry `wants`, and `exact` where the question needs the exact spot. A
client that has the person's yes answers with `answers: [{"question": 0, "given": {"latitude": 52.52, "longitude": 13.4,
"accuracy_m": 1000, "at": "2026-12-28T14:03:00Z"}}]` and `question_asked_at`. Without `exact` the server refuses more than
two decimals, about a kilometre; it refuses `given` where the question did not ask for it, and a time to come. Words
alone still answer such a question. The agent repeats a place in its searches and its answer, so a run that was given one
is not exported (`409 not_exportable`), nor is any run of its team: each says `not_exportable: "location"`, for a client
that shares a run in another way, and nothing is learned from them. An agent that keeps files between its runs can write
the place there: that is not checked. Unset, the tool, the routes and the served document are as they were.

A run names up to `limits.max_files_per_run`, 20, ready files in `file_ids`: an unknown, pending or repeated one is
`422` at `file_ids` before anything starts. Each is copied, never linked, into the run's `work/inputs/` at its `path`,
folders kept, before the run's process starts, whatever its harness; a name already taken gets a suffix (`notes-2.txt`,
`docs-2/`), the same for the same files in the same order. The run reads them as any file of its workspace, and
`GET /v2/runs/{id}/files` lists them. A run's opening message is saved beside them as `inputs/message.md`, its
`content` byte for byte, so an agent can name it to a subagent instead of copying it (a run with no text `content` has
none; an upload at that path takes `message-2.md`); the files line never names it. An agentic run is told of them in its first message, on every harness: after the
input's `content` and a blank line, one line,
`Files for this run: "inputs/notes.txt" (32 B), "inputs/docs/plan.md" (1.5 KB).`, each file by the path the run's tools
take, quoted as a JSON string with a control, format or separator character as its `\uXXXX` escape (so no name forges an
entry or reorders the line), and its size, at most 20 and then how many more, and never past what the run's door takes
in one message (fewer named, then only how many). That is the message the harness gets, so it is the timeline's first
`user_message`; the run's `input` stays as it was sent. A run given no files is sent its `content` as it is. A deleted
upload stays in the runs that copied it; a run started after names it in vain. Each upload is kept in
`DIR/files/<file_id>/`, 0600. A start clears the temp files a crashed upload left (`.incoming.*.tmp` in `DIR/files/`,
`bytes.*.tmp` in a file's folder), each only when it is a regular file (a `DIR/files/` that is a link is not swept), and
logs `event=uploads_swept removed=N`. `upload.expires_at`, which the contract requires, is advisory and not enforced in
this release: a `PUT` after it is still taken.

With Archil on (Mode 2), uploads live on Archil, not in `DIR`, so a runner needs no disk of the server's. The server
keeps them on an Archil disk of its own, `agentrun-<server id>-files`, made by its first upload, at
`files/<file_id>/` (the same bytes and record). Listing, reading and deleting read that disk; the routes, limits and
answers are the ones above, but the bytes are held in the server's memory (up to 50 MiB a file) instead of streamed to
disk. Each file is also named in an index, `files/workspaces/<the workspace's digest, or unscoped>/<file_id>`, so a
workspace's `GET /v2/files` reads only its own files' records. The first such list a server process serves starts a pass,
in the background, that names every file the index doesn't (those of an older server included). The pass lists the index
first; until it ends, a list reads its own files' records and those of the files the pass found unnamed, so after a
restart on a disk whose files are all named it reads only its own. Later lists use the index. When a run is started with `file_ids`, the server copies each file into the run's folder on its disk, at
`work/inputs/<path>` (the launch's `archil_disk`, else its agent's, made first when the agent has none), before the run
is queued, for at most 65 s. The server copies 2 files at a time across all the runs it is starting, because Archil
resets a connection carrying more large writes at once; 20 files of 10 MiB took 11 to 14 s. A copy that fails or takes
longer refuses the start with `424 upstream_failed`; one that took too long says how many files and how much it was. No
run is made and what was copied is removed. While the copy runs, a cancel of the run's id (one the create named in
`run_id`) stops it: the create is refused with `409 agent_not_runnable`, and the cancel is `404`, since there is no run.
It stops too when the API key that sent the create is revoked (`401`), and when a caller that sent no `Idempotency-Key`
hangs up; one that sent a key finds its run by sending the create again under it. The run's claim then finds its files in place and reads no upload. Files
uploaded while Archil was off stay in `DIR/files/` and are not seen while it is on, and the other way round.

In Mode 2, an uploaded file that no run names is deleted once it is older than `AGENTRUN_UPLOAD_RETENTION` (default
`7d`; a whole number with `ms`, `s`, `m`, `h` or `d`, or `off` to keep every file). The server sweeps its uploads disk
once an hour and logs `event=uploads_expired removed=N`. A file is kept while a run the store still has was started with
it, or while a run started with it in the last hour (whose row may not be written yet). A file kept by a run that has
since been deleted becomes unnamed and goes after the retention. Mode 1 keeps every upload, as before.

## Agent home

Each agent has a home, a directory of its own at `<data>/homes/<key>/`, kept across its runs; runs do not see it yet.
The key is the agent's id in lower case and 16 hex digits of the id's SHA-256, so two ids that differ only in case
(`keeper`, `Keeper`) never share a home on a disk that folds case, as macOS's does by default. `GET /v2/agents/{id}/home/files` lists every file in it, recursively, in the shape of a run's file list (with
`agent_id` in place of `run_id`), and a home never written to lists none. Below it, a file's own path: `GET` reads the
file as a run's file is read, and `PUT` writes the raw body as the file, whole (a temporary file renamed over it,
`0600`), making the directories on the way and the home itself on the first write, and answers its entry; of two writes
at once, the last wins. A body over `capabilities.home.max_file_bytes` (`limits.max_body_bytes`) is `413`.
`DELETE` removes a file (`204`; `404` when it is not there) and leaves an emptied directory in place. Paths are checked
as a run's are, a write goes at most 16 directories deep (as deep as the list goes), and a link anywhere on the way is
never followed: a read is `404`, a write or a delete
`403 system_file_forbidden`. `learning/` and `sign-ins/` (the agent's [saved sign-ins](#saved-sign-ins)) are the
server's alone (`capabilities.home.host_owned`): the list shows each as one entry, `{"path": "learning", "host_owned":
true}`, with none of what is in it, and a `GET`, `PUT` or `DELETE` at or under one, however the path is spelled
(`./Learning/x`), is `403 system_file_forbidden` (`details.reason` `host_owned`). A read's refusal names where to read
it instead: the learning API (`/v2/agents/{id}/learning`) on a server that has that route (on one that does not, `the
server keeps learning/ for itself; this server has no learning API yet`), and `/v2/agents/{id}` for `sign-ins/`. A host-owned name is matched by its
first segment folded (compatibility form, any case, no combining marks) and, where that segment and `learning/` are both
on disk, by identity (the same
device and inode), so a disk that takes another spelling for one name is refused the same way. A path takes only plain
segments: each its own NFC form, with no default-ignorable code point, or it is `400 invalid_file_path`. An archived agent's home is read and written as
its definition is. A write is held to its directory through `/proc/self/fd`; where there is none (macOS),
`capabilities.home.writes` is `false` and `PUT` and `DELETE` are `501 unsupported_here`, as Node has no `openat` to
write safely by path, while the list and reads still work. `GET` and `PUT /agents/{id}/home`, the contract's packed home, are not served (`501 unsupported_here`, naming `home.export` or `home.import`).

## For coding agents

A coding agent (Claude Code, Codex) sets the server up and drives it with
[`skills/agentrun-serve/SKILL.md`](skills/agentrun-serve/SKILL.md), shipped in this package. `GET /llms.txt`, at the
server's root and without a credential, is the API in brief ([`src/llms.txt`](src/llms.txt)), with no data of the
server's.

`POST /v2/mcp` is the MCP endpoint: Streamable HTTP in its simplest form, one JSON-RPC message per POST answered as JSON,
with no stream and no session. It speaks protocol revision 2026-07-28 and the ones before it (2025-11-25, 2025-06-18,
2025-03-26, 2024-11-05). A 2026-07-28 request needs no handshake: it names its version and its client's capabilities in
its `_meta`, and its `MCP-Protocol-Version`, `Mcp-Method` and (for `tools/call`) `Mcp-Name` headers say what its body
says, else it is `400` `HeaderMismatch` (-32020). `server/discover` answers the versions, the capabilities (`tools`, and
`extensions`: the Tasks extension, below) and the instructions; it and `tools/list` say a client may keep them for an
hour (`ttlMs`, `cacheScope` `public`). A 2026-07-28 result has `resultType` `complete` or `task` and names this server in its
`_meta`; a method the endpoint lacks there (`initialize` and `ping` among them) is `404`. A version it does not speak is
`400` `UnsupportedProtocolVersion` (-32022), listing those it does. An older client opens with `initialize`, which agrees
its version (else 2025-11-25), and is answered as before. `tools/list` gives an `outputSchema` for `whoami`, `runs_files`
and all `computers_*` and `disks_*` tools. It describes the tool's `structuredContent`, including refusals and the result
of a completed task. `computers_search` and `computers_code` put their text in `structuredContent.text` and keep
images in `content`. A `computers_call` answer cut at 64 KiB has `truncated: true` and the shortened `text`.

A 2026-07-28 client that declares the [Tasks extension](https://modelcontextprotocol.io/extensions/tasks/overview)
(`io.modelcontextprotocol/tasks` in its `clientCapabilities.extensions`) gets `runs_start`'s run as a task:
`resultType` `task`, `taskId` `run:<run_id>`, `ttlMs` null (a run is kept until it is deleted) and the run's
`poll_after_ms` as `pollIntervalMs`. A task is the run itself, read through the run routes with the caller's token, never
a record of its own. `tasks/get` says `working` while it runs; `completed` with `runs_get`'s answer as its `result` once
it ends (a failed run too, its result marked `isError`, as the extension keeps `failed` for JSON-RPC errors); and
`cancelled`. A run's question is `input_required`, its `inputRequests` a form for the answer when the client declares
`elicitation`, which `tasks/update` sends as the answer to that question alone (`question_asked_at`): an answer that
lands after the question was answered (another update, or the console) is acknowledged and dropped, and any other
refusal of the message (a blank answer, one too long) is the update's error, `-32602` with the route's `code` in its
`data`. An approval, a spend cap, or a hand-back the agent asked for in its browser or on its desktop or phone is a URL
to the run's page when it declares `elicitation.url`; a wait it can show neither way stays `working`, its
`statusMessage` saying what the run waits on and how it is settled (a hand-back: what to do, when it is done, and its
hand-back route). A workflow run a person paused stays `working`, its `statusMessage` saying how it is resumed.
`tasks/cancel` cancels the run; one that already ended is acknowledged, and a refusal of the cancel (a run only its own
application can stop, an SDK run or a CLI session's, is `409` `not_continuable`) is its error, `-32602` with the
route's `code` in its `data`. Each takes the task id as its `Mcp-Name`; an unknown task is `-32602`, and a
caller that does not declare the extension is `400` `MissingRequiredClientCapability` (-32021). A client that does not
declare it gets the queued run, as before.

For a Tasks client, `computers_start` returns the computer immediately if it comes up within the wait. If it is
still starting, the client gets a task with ID `start:<first run id>`. Poll `tasks/get` with that ID. Each poll
advances the same start through `GET /computers/held/{id}` and reports `working` until the start ends. On
`completed`, check `result.isError` for a refusal. On success, use `result.structuredContent.id` for calls and
release. The result matches a retry under the same key (`why: "replayed"`), so the computer's ID can differ
from the first run's if another provider supplied it. `tasks/cancel` requests release of a pending start.

The endpoint offers twenty-nine tools.

| Tool | Routes |
| --- | --- |
| `whoami` | `GET /capabilities`: the token checked, and what this server runs, with its deployed `commit` (`AGENTRUN_COMMIT`, else `RENDER_GIT_COMMIT`) and `schema`, a hash of its `tools/list`. |
| `agents_list`, `agents_create` | `GET /agents`, `POST /agents` (the arguments are the definition; `definition` carries any other field, checked by the route; `idempotency_key` is its `Idempotency-Key`). |
| `agents_revise` | `GET /agents/{id}`, then `PUT /agents/{id}/definition` with the fields given changed, on that revision (`If-Match`). |
| `runs_start` | `POST /agents/{id}/runs`, answered at once; `idempotency_key` is its `Idempotency-Key`. |
| `runs_get` | `GET /runs/{id}` (its `pending` is a waiting run's question), with `console_url`. |
| `runs_events` | `GET /runs/{id}/timeline` with `limit` (100 by default). |
| `runs_files` | `GET /runs/{id}/files`, or one file's text up to 64 KiB. |
| `runs_respond`, `runs_cancel` | `POST /runs/{id}/messages` (`idempotency_key` is its `Idempotency-Key`), `POST /runs/{id}/cancel`. |
| `computers_providers` | `GET /computers/providers`: the providers that can give a computer here, ranked, each other one skipped saying why, and the ones with no keys here as one `unconfigured` list (`GET /computers`). |
| `computers_start` | `POST /computers/held`, waiting up to 50 s, then a task for a Tasks client or `starting` with its `idempotency_key` for other clients. |
| `computers_call`, `computers_release` | `POST /computers/held/{id}/call`, `DELETE /computers/held/{id}`. |
| `computers_exec` | `POST /computers/held/{id}/exec`; to a client that takes MCP tasks, a task its `tasks/get` follows through `/call` while it runs, and once it ended through `GET /computers/held/{id}/exec/{process_id}` (which keeps its end: `ended_by`, and `ttlMs` to its `kept_until`). |
| `computers_push` | `POST /computers/held/{id}/push`, the archive given as `tar_base64` or downloaded from an https `url` on a public host. |
| `computers_volumes`, `computers_volume_delete` | `GET /computers/volumes`, `DELETE /computers/volumes/{name}`. |
| `computers_port` | `POST /computers/held/{id}/ports`: start the server first, then open its TCP port through the provider's tunnel. Keep the returned token secret. If nothing listens on loopback or all interfaces, the relay provider returns `424 upstream_failed` before opening a tunnel. If the server stops later, an HTTP request that reaches the relay gets a 502 naming the port. |
| `computers_list` | `GET /computers/held` (`name` filters), the ones let go in the last day too, and each start still on its way, `starting`. |
| `computers_search` | None: the typed `computers` API a `computers_code` script calls, as TypeScript declarations rendered from the computer tools' schemas and docs. |
| `computers_code` | The routes of the computer tools a script calls: `computers.<name>(args)` is `computers_<name>`. |
| `disks_list` | `GET /workspace/disk` shows the disk's id, whether it is pending and each agent's folder. |
| `disks_files` | `GET /workspace/disk/files` lists `desk/` and `agents/` by default, or the folder given as `under`. |
| `disks_read` | `GET /workspace/disk/files/{path}` reads up to 64 KiB of text and gives the file's download URL. |
| `disks_write` | `PUT /workspace/disk/files/{path}` creates or replaces a file with the UTF-8 text in `content`. |
| `disks_delete` | `DELETE /workspace/disk/files/{path}` removes one file and answers `{path, deleted: true}`. |
| `disks_search` | None: the typed `disks` API a `disks_code` script calls, as TypeScript declarations rendered from the disk tools' schemas and docs. |
| `disks_code` | The routes of the disk tools a script calls: `disks.<name>(args)` is `disks_<name>`. |

Each tool calls its routes in process, with the caller's token, so it checks and answers as they do: the route's JSON is
the result's structured content (and its text), and a refusal is a result with `isError` holding the route's `error`. A
run is started, then polled with `runs_get`; no call is held open for one, and a question a run asks waits as its
`input_required` state, for `runs_respond` or a person in the console. No call stays silent for the 60 s a stock Claude
Code cuts a tool call that sends nothing at (unless its `MCP_TOOL_TIMEOUT` raises it), since the endpoint answers each
call whole: a tool that has not answered within 55 s is answered in its place as a tool error (`still_working`) that
names the tool, says its work may still be going and says how to read what it did, and a `tasks/*` method past 55 s as
an error that says to ask again. Only a read is `retryable` there, or a write under a key: `runs_start`, `agents_create`,
`runs_respond` and `computers_start` send their `idempotency_key` (`mcp-<uuid>` made when none is given) as their
route's `Idempotency-Key`, so their late answer carries the key, and the same call again with it answers what the first
did (the same run, agent, message or computer) and does it no second time. Every other write tool's late answer says
what to read to learn whether it took effect, `retryable: false`. The endpoint takes the Bearer token only (the
page's session cookie is never taken there), refuses a browser `Origin` other than this server's own, and on loopback
refuses a `Host` that is not a loopback name, as every route does.

**Computer tools.** Always listed: ten tools that get a client a held computer from the best provider here and let it go, each one of the [held computers' routes](#a-computer-held-for-you), so they rank, start, fall back and let go as the routes do: `computers_providers` (the providers whose keys and daemon are ready here, a vendor's sandbox on a server whose run folders are on its own disk too, since a held computer mounts no run folder; ranked by measured boot time, round trip and price, each with its isolation, GPU types and images, the image its operator names here, `AGENTRUN_E2B_TEMPLATE` or `AGENTRUN_DAYTONA_SNAPSHOT`, first), `computers_start` (falling back to the next pick when one is at capacity), `computers_call`, `computers_exec` (a long command in the background), `computers_push` (a tar of code unpacked into a folder, skipped when its `files_hash` is the last push's), `computers_volumes` and `computers_volume_delete` (the named volumes a sandbox's `volumes` mounts), `computers_port` (a port of the computer open through its provider's tunnel), `computers_list` and `computers_release`. The measured table ships in the package and is judged by its own dates, never by the clock: a provider whose last conformance pass is more than 14 days before the table's newest measurement is skipped, one measured with no pass is offered last saying why (`demoted`), and each pick's `age_days` shows how old its measurement is on this server's clock without changing the order. `computers_exec` answers a client that declares the Tasks extension a task, `exec:<computer id>:<process id>`: `tasks/get` says `working` with the ends of its output, then `completed` with its `exitCode`, `signal`, `ended_by` (`itself`, or `release`, `cap` or `idle` when its computer's let-go killed it) and the last 24 KiB of `stdout` and `stderr` at most (as text when both are UTF-8, else base64 of every byte; less when the answer would pass 64 KiB, cut from the start of the longest, its `note` naming the first byte shown of each), its end kept from then for a day (`ttlMs` from its `createdAt` to when that end goes, as the extension counts it; `null` while it runs), and `tasks/cancel` kills it (`process.signal` KILL); once `computers_release` let the computer go, `tasks/get` answers the end the release kept for a day (one still running then killed by it, `ended_by` `release` in the release's `processes`), and a task with no end kept is `-32602`. Any other client gets its `process_id` and a `poll` line: `process.wait` with `timeoutMs` 50000, under the 60 s Claude Code cuts a tool call that sends nothing at unless its `MCP_TOOL_TIMEOUT` raises it, then `process.read`. A client says what it needs, not which vendor: `gpu` ({type, count}, by the vendor's own type names), `image` (one the provider offers for the kind by name) and `isolation` (the least it takes: container < gvisor < microvm = vm < machine), and a sandbox's or a desktop's size (`size` by name, or `cpus` and `memory_gb` at least, each pick listing its `sizes`), on both `computers_providers` and `computers_start`; the router picks only among providers whose descriptor's configuration gives them, says why it skips each other one, and a named provider that can't is refused in words. The start's answer says what the computer got as its run reads it (`image`, `gpu`, `size`). `computers_start`'s `idempotency_key` is the start's `Idempotency-Key`: a retry answers the computer the first call got and makes no run. A start given none is made under one of the tool's own (`mcp-<uuid>`). A start still pending after 50 s continues. A Tasks client polls as described above. For other clients the tool answers `{id, state: "starting", idempotency_key, next}` (a retry under the key with `wait: false`, one step); `computers_start` again with the same arguments and key moves that same start on and answers the computer once it is up (its `id` the run of the provider it came up on, as the route's is: another than the `starting` one's after a fallback), and `computers_list` lists the start meanwhile, `starting` under its `id` with the provider it is on, from its runs as stored, until the start's deadline (one past it with no computer up is over, as every read of it finds): it only reads (its `readOnlyHint` holds) and moves no start on. `computers_release` answers `released: "requested"` once its release outlives 50 s; it goes on. `computers_call` asks the computer to wait 50 s at most: an `exec.run` with no `timeoutMs` gets 50000 and one over it is refused (`params.timeoutMs`), pointing to `computers_exec`, since the computer kills a command still running at its `timeoutMs` (SIGTERM to it and every process it started, SIGKILL 2 s later), and an answer with `timedOut` says so in its `note`; a `process.wait`'s `timeoutMs` is capped at 50000, a `note` saying so; an `input.actions` batch that takes more is refused (`params.actions`), nothing sent, counting its waits, holds and the `ms` its actions name, and where `ms` is left out the computer's own (a `long_press` 800 ms, a `swipe` 300, a `pinch` 400 on a phone), 60 ms in a double tap and 100 ms before an action that follows a `key`; and a `ui.act`, which runs its steps, settles (up to 3 s for each window it reads: the window of an app that came in front unless it waits for a window, its own, and an expect's window; after a verified `set`, half a second and the reads again) and waits for its expect one after the other, is refused with nothing sent when what its steps hold a phone for (each step up to 400 ms waiting for a sign it landed; a drag's `ms`, 300 when it names none; with `foreground: true` a right click's 800 ms touch, 60 ms between a click's taps, 500 ms for a field typed into to take the focus, and a scroll's swipe, its larger of `dx` and `dy` in ms, 300 at least, plus 30), the settle and its expect's `timeoutMs` (5000 when left out) add up to more than 50000 (`params.expect.timeoutMs`, or `params.steps` when the steps alone leave no room), never cut short once its steps have changed the screen. The first provider's run is created under the key in a key space of the routes' own that no client's `Idempotency-Key` can name (so a `POST /runs` under `job` is never a start's), each next one under an id made from the first's, and a retry reads them back (`AgentRun-Replay-Only`). A retry answers only a run a start made: any other is refused (`idempotency_mismatch`), never released or cancelled. What the tools add to the routes: their arguments' names (`minutes` for `hold_minutes`, `max_seconds` for `limits.max_seconds`, `gpu`, `image` and `isolation` for `needs`), `computers_call`'s exec timeout and waits of 50 s at most, a screen shot read whole and answered as an image, output as text where it is UTF-8, and an answer cut at 64 KiB. Every token holder can start computers on the providers whose keys this server has; with no provider ready, `computers_providers` says why for each one, the ones with no keys here as one `unconfigured` list of names, and `computers_start` is refused `computer_unavailable` with what it skipped (`skipped` and `unconfigured` alike). A server whose token holders must not spend those accounts saves no provider keys. A held computer is let go once no call came for its minutes (30 by default, 120 at most), at `computers_start`'s `max_seconds` (its `limits.max_seconds`), by `computers_release`, and by the janitor once it is past its deadline or its run is over; no spend cap ends it, and a `max_cost_usd` sent to `computers_start` is refused saying so. `computers_start`'s `name` labels it, and `computers_list` shows each one's `name`, `state`, `age_s`, `gpu_seconds` and, once it ended, `ended_by`.

Before paying for a GPU, check each pick in `computers_providers`. Under `network.mode` of `allow`,
`network.hosts` lists the permitted names, including wildcard rules, for ports 80/443 only.
For example, Git over SSH on port 22 stays blocked even when its host is listed. The other modes are `none` and `open`.
`network.managed_by` identifies the server or the vendor. The computer's start and read show its own launch
policy, including the winning provider after fallback. A computer without a snapshot reports `unknown`.
If a download is denied, name the blocked host (for example, `download.blender.org`) and ask the operator
to review the list. This field is read-only.

`computers_call` is for short calls only (up to 55 s). For longer commands use `computers_exec`: a client with
MCP Tasks follows its task with `tasks/get`; any other client waits with `process.wait` and reads with `process.read`.
Inside `computers_code`, use the returned `process_id` and the polling instructions. Scripts never have MCP Tasks.
The synchronous `exec.run` limit is 50,000 ms. If a call timed out, check its effects before starting it again.

**Disk tools.** If `disks_list` answers `not_found`, make the workspace's Archil disk with `agentrun fs setup` or
`POST /v2/workspace/disk`. Give paths from the disk's root. To read a pane's files, call `disks_files` with
`{"under":"wt/<pane>"}`, then pass a listed `path` to `disks_read`. A list cut at 2,000 files or 16 folders deep
says `truncated: true`. For cut text or a binary file (`text: null`), download the whole file at `url` with the token.
Only `desk/` and `agents/<agent>/` take writes and deletes. A write replaces the whole file and the entire MCP
request must fit in 1 MiB. Deleting a folder gives `invalid_file_path`, deleting a missing file `not_found`.
`disks_code {code, language}` runs a script over the disk tools as `computers_code` does over the computer tools
(`await Promise.all(paths.map((path) => disks.read({path})))` reads many files in one tool call); `disks_search` answers
its typed `disks` API. A disk call holds nothing billed, so its answer names nothing left held.

**Code mode.** `computers_code {code, language}` runs a script over the computer tools in one tool call, as Cloudflare's
Code Mode does for an API: `computers.<name>(args)` is the tool `computers_<name>` with those arguments, run with the
caller's context (its route in process, under the caller's token), its value the tool's structured answer, and a refusal
thrown with its words. `computers_search {query}` answers that API as TypeScript declarations rendered from the tools'
input schemas, descriptions and docs (what the tools' short listings leave out), so it never drifts from what they take,
and a computer tool added is a call of the API. A script runs on the run's codemode engine (`codemode`): a QuickJS VM in
a worker, or Monty for `language: "python"`, each in the jailed child under `AGENTRUN_SCRIPT_JAIL=required`, with no
network, environment, keys, files or clock of its own; only its console output and returned value come back. A
JavaScript script's calls run as it makes them (16 at once at most), so `await Promise.all(...)` fans them out; a Python
script's run one after another. A script has 90% of the endpoint's answer time (49.5 s), counted from the call with
its engine's start in it (a jailed child's can take seconds cold; one that takes all of it answers that nothing ran,
a cold start, to call again), and the answer names each
computer it started and did not release, and each start still on its way when it ended (by its `idempotency_key`): each
is held, and billed, until released. A call the deadline cut, or one the script never waited on, goes on to its own
end, and a script counts until every call it made has ended: at most 8 count at once on a server; one more is refused
`too_many_scripts`, retryable. This is script execution on the server: the engine's sandbox (and the jail where it is required) is the
boundary, and every call it makes is one the caller's token could make itself.

A number argument that arrives as a string holding one (`"minutes": "5"`) is refused on that argument, nothing done, in
words that say the client's tool list is older than the server's (naming `whoami`'s `schema`) and to reconnect: a client
that never read an argument's type sends it as a string.

A long command keeps its computer: the hold lets a computer go once no call came for its minutes (`hold_minutes`, `computers_start`'s `minutes`: default 30, at most 120) and no process the owner started in the background (`computers_exec` or `process.start` through `POST /runs/{id}/computer/call`, `POST /computers/held/{id}/call` or `computers_call`) still runs on it. When the count runs out, the runner asks the computer (`process.list`) which of those still run; while one does, the count starts again, and the hold's journal entry says so, so `computer.held.until` stays true. When it sees the last of them ended, the count starts once more, so the owner has at least the hold's minutes after the end (at most twice them) to read the result. A failed listing on a capped computer leaves the command pending until the next check.
The computer can keep accruing charges until the result is known, you release it, or it reaches
`max_seconds`. A hold without a cap still expires on a failed listing. The computer's lifetime still bounds it: 24 hours at most, less on a provider whose own cap is shorter. A 3-hour training job runs to its end with no call in between; the computer is billed meanwhile, so release it once you have read the result.

```sh
claude mcp add --transport http agentrun "$AGENTRUN_BASE_URL/mcp" --header "Authorization: Bearer $AGENTRUN_API_KEY"
codex mcp add agentrun --url "$AGENTRUN_BASE_URL/mcp" --bearer-token-env-var AGENTRUN_API_KEY
```

## Harnesses

A definition names the harness that runs it: `pi` (the default, and what a definition that names none gets),
`claude-agent`, `codex`, `opencode`, or one of this server's harness modules adds (below). Any other is
`422 input_invalid` on `definition.harness`. Every answer names it. An edit
(`PUT /agents/{id}/definition`) that names no harness keeps the agent's, as it keeps its skill files; name `pi` to move it
back.
`GET /v2/capabilities` lists each in `harnesses`, with `available` and, when not, the `reason`, and `default_model`: the
model the harness runs when a definition names none (`provider/model-id`, as a save and a run resolve it), or null where
it runs none (the harness does not run here, or no default model here runs on it: claude-agent never takes a gateway's
model). Its `models` are those a save takes, each vendor's featured models first (Claude Sonnet, Opus, Haiku and Fable,
GPT-6.2 Sol and Astra, Gemini 4, Grok, DeepSeek, Particle-1), then the rest of the vendor's current models in pi-ai's
catalog: neither dated (`-20251001`), a preview, nor an earlier version of one the catalog carries later
(`claude-opus-5` beside `claude-opus-5-5`); `ready_models`, those of them a run takes now, their provider connected here
(its key set, or the ChatGPT sign-in where that is how the harness runs them). One that lacks only its key is in `models`
and not in `ready_models`: a save of it warns, and the console's Model picker lists it only when asked. A definition naming a
harness this server does not run yet saves with a warning on `definition.harness`, and a run of it is
`409 agent_not_runnable` with `details.harness`; it never runs on pi instead. This server runs pi always, and
`claude-agent`, `codex` and `opencode` when each adapter's package, pins and provider endpoint check out; the harness's
`reason` says what is missing. With a ChatGPT plan signed in, pi and codex need no key
([on a ChatGPT plan](#on-a-chatgpt-plan)); claude-agent and opencode still do.

An image built with `AGENTRUN_BAKE_HARNESSES` can supply `claude-agent`, `codex` and `opencode` directly. A verified install at
the pin needs no link in the data and no fetch. Each claim checks it again. A refused install blocks that harness
even if a copy exists in the data. On upgrade, stop older writers and check for `harness_links_clean` for each
harness. If a volume mount already changed image permissions, start a fresh container after cleanup.
See [install checks, pending cleanup and rollback](src/harness-install-SPEC.md), and, for a server that fetches nothing,
[OpenCode on an API-only server](#opencode-on-an-api-only-server).

Without the image's install, the first run on each harness (or the first agent saved on it) installs the version AgentRun
pins (`@anthropic-ai/claude-agent-sdk@0.3.358`, `@openai/codex@0.180.0`) from npm into `<data>/harnesses/claude-agent`
or `<data>/harnesses/codex`, with the npm that runs the server, once. An API-only server never fetches a harness.
Each install is pinned by the lock the server ships, `harnesses/claude-agent/` or `harnesses/codex/` (a package.json that names the package at the pin, and npm's lock
for it: every package of the tree, the platform packages that hold the Claude CLI or the Codex binary and the peers'
dependencies included, by sha512), which `npm ci --ignore-scripts --include=optional` holds every tarball to, from
whichever registry the person's npm config names; a config that omits optional packages still gets this platform's CLI.
It lands whole or not at all: npm writes into a fresh directory beside the install's own, the result is checked there
(the package at the pin, its entry, this platform's CLI or binary, and for Claude the MCP library), then it is renamed
into place and made read-only. `node scripts/harness-locks.mjs` makes the locks again when a pin moves (`--check`
checks them). Every run that needs one waits for that one install, its ready time counted from the install's end, and
shows a `phase` row, `Installing Claude Code (first use)…` or `Installing Codex (first use)…`, while it does. Each run
then loads the harness from its own packages inside its install and nowhere else, never from a `node_modules` above it;
a tree that is not whole is installed again. Until it is installed, capabilities list the harness with `installs:
"on_first_use"`. When npm fails, the run fails and its error names the command that installs it by hand, the same locked
install: the shipped `package.json` and `package-lock.json` copied into a fresh `<data>/harnesses/<harness>.new`, `npm ci
--ignore-scripts --include=optional` there, then that directory put in place of `<data>/harnesses/<harness>` (made
writable first: the server leaves its install read-only). A server that stops
mid-install stops its npm (SIGTERM). `opencode` needs `opencode-ai@1.19.5` installed beside the server (an exact optional peer of
it), and its model goes where codex's does: the gateway at `AGENT_MODEL_BASE_URL`, or
OpenAI with `OPENAI_API_KEY`, on the Responses API. The packages and pins are checked once, at the start
(`event=harness_offers why=start`): a harness
installed after it, or put back on its pinned build, stays unavailable until AgentRun restarts, and its reason ends
saying so, `once it is installed, restart AgentRun to pick it up` or `once the pinned build is installed, restart
AgentRun`. Run from npx, a reason whose install line is the npx line that starts the server with what is missing needs
no such clause: running that line is the restart. A reason a setting fixes (a model key, say) names no restart.

`claude-agent` sends its requests to `ANTHROPIC_BASE_URL` (else Anthropic) with `ANTHROPIC_API_KEY` and Anthropic's own
model id, and prices the run by it: a revision's `anthropic/<model-id>`, its dots as dashes, so OpenRouter's dotted name
(`anthropic/claude-sonnet-5.5`) and Anthropic's own (`claude-sonnet-5-5`) are one model. `pi` sends its Anthropic models'
requests there too, compaction, a hosted search, a learned node and a grade included: to `ANTHROPIC_BASE_URL` with
`ANTHROPIC_API_KEY` as `x-api-key` alone (never `ANTHROPIC_AUTH_TOKEN` or an OAuth token), and capabilities read its
Anthropic default ready only where that route runs (`models.needs: "key"` without `ANTHROPIC_API_KEY`, or with an
`ANTHROPIC_BASE_URL` a key may not go to, whose run is refused in its words). Such a base refuses Anthropic's route
alone: a model of any other provider runs as it does without it. `codex` and `opencode` send their requests
to serve's gateway (`AGENT_MODEL_BASE_URL`), else OpenAI with `OPENAI_API_KEY`. A harness with none of its own settings, where
`OPENROUTER_API_KEY` is set, runs through OpenRouter (`https://openrouter.ai/api`, the key as a bearer token):
claude-agent on its Messages endpoint, with Anthropic's own id on the wire (OpenRouter takes it: its Claude Code guide
says its "Anthropic Skin … handles model mapping") and the run priced by OpenRouter's catalog entry; codex and opencode on its Responses API, with the model's whole id (`openai/gpt-6.1-terra`). On that key alone the defaults are
`openrouter/openai/gpt-6.1-terra` for pi (pi-ai's OpenRouter provider, on the bearer route), `anthropic/claude-sonnet-5.5` for
claude-agent and `openai/gpt-6.1-terra` for codex and opencode; a direct provider's key gives the default for its harnesses where it is
set. A model named `openrouter/<vendor>/<model>` (pi's name for it) goes through OpenRouter on every harness. On a harness
of Anthropic's Messages or OpenAI's Responses whose proxy forwards AgentRun's model route (claude-agent, codex, opencode,
goose), with no gateway, a model of another vendor than the wire's (`openrouter/moonshotai/kimi-k2.5` or
`openrouter/openai/gpt-6.1-sol` on claude-agent, `openrouter/anthropic/claude-sonnet-5.5` on codex) runs through that
route, as an Ollama model does: its requests are translated from the harness's wire onto OpenRouter's chat completions,
on the server's OpenRouter key (the harness's proxy holds none), and the run is priced by OpenRouter's catalog entry for
the model. The harness's own web search does not run on it. The wire's own vendor's model stays on OpenRouter's endpoint
for that wire, untranslated, as above. The picker still offers each harness its own vendor's models: such a model runs
where a definition names it. An endpoint
the host names never gets OpenRouter's key: `ANTHROPIC_BASE_URL` without `ANTHROPIC_API_KEY` is refused. A model with more
than one segment after its provider (`anthropic/anthropic/claude-sonnet-5.5`) is refused, naming the form to use. A provider
that refuses the run's key (401) fails the run naming the key and where to set it ("OpenRouter refused
OPENROUTER_API_KEY (401: User not found): set it where AgentRun starts, or save it in Settings → Model keys."), on every
harness, with the provider's first sentence only.
Every request to OpenRouter carries AgentRun's app attribution (`HTTP-Referer: https://github.com/Parcha-ai/agentrun`, `X-OpenRouter-Title: AgentRun`), so a self-hosted server's usage on its own key counts toward AgentRun's listing on OpenRouter; `AGENTRUN_OPENROUTER_ATTRIBUTION=off` where AgentRun starts sends none.

**Claude Code through a gateway.** Set `ANTHROPIC_BASE_URL` to a gateway that speaks Anthropic Messages, such as
LiteLLM's `/v1/messages`, and `ANTHROPIC_API_KEY` to the key it wants, or any placeholder when it adds its own. No
Anthropic key is needed, and capabilities show claude-agent ready. The base follows `AGENT_MODEL_BASE_URL`'s rules: https,
or plain http to this machine only, with one trailing `/v1` dropped. The gateway must:

- take `POST <base>/v1/messages` (Claude Code adds `?beta=true`) with the key in `x-api-key`, never as a bearer token, and
  accept the `anthropic-version` and `anthropic-beta` headers the pinned CLI sends;
- accept Anthropic's own model ids (`claude-haiku-5-5`, with dashes);
- report each answer's usage: the run is booked from it at serve's catalog price for that id. When the gateway's
  response carries a positive `x-litellm-response-cost` (LiteLLM's), that figure is booked instead, with the catalog's
  kept beside it; a missing, malformed or zero figure (LiteLLM writes 0 on a streamed answer) leaves the catalog price.

AgentRun asks Anthropic's token count only on `api.anthropic.com`, so through a gateway a run's `max_cost_usd` holds each
request at a bound from its size instead. The same setting routes pi's Anthropic models (above). Contract test:
`test/gateway-contract.test.mjs` ("claude-agent through ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY").

`claude-agent` loads the revision's skills itself: the model is shown each as `agentrun:<name>`, loads one with the Skill
tool and reads its other files with `read_skill_file`, and the system prompt holds the instructions alone. It does so on
every server, one that serves others included, with the CLI's guards on: no settings sources (a `.claude/` folder in the
workspace loads nothing), every hook off, a skill's shell injection off, the CLI's own reads of absolute paths denied,
and each `SKILL.md` handed over cut to its name and description, so a hook a skill declares never runs. A skill the
adapter does not take (a name that is not lowercase letters, digits and dashes, a `SKILL.md` without front matter giving
its `name` and a `description`, a file path that is not plain or is deeper than five segments) stays inlined in the
system prompt; so do all of them when together they hold more than 1 MiB. On `pi`, `codex` and `opencode`, a run with the
`read` tool is told each skill's name, what it is for (its `description`) and its `SKILL.md`'s path under
`.agents/skills/`, and reads the file with `read` when the skill fits the step it is on; a run without `read` (one with
`bash` alone included, whose `cat` would read the folder the run's computer can write) gets every `SKILL.md` inlined in
its system prompt.

Every claim of a run, a follow-up's included, takes its skills from the revision (a moved project's from its pinned
snapshot), never from the run's folder. At every claim the server makes `.agents/skills/` the revision's exactly: a file
whose bytes differ is written again, a file or skill folder the revision lacks is removed, and a link or a folder at a
revision file's path is replaced. During the claim, the run's `read` (and its other reads through the server: `stat`,
`list`, `grep`) answers every path under `.agents/skills/` from the claim's skills, never from the folder, so a rewrite
the run's computer makes mid-claim is not what the model reads, and a path the revision lacks reads as not found. The
same holds for every harness that reads its skills on demand (pi, an ACP harness, a moved project on any harness) and
for a desktop's or a phone's own skill. A file whose name a disk that folds case reads as `SKILL.md`, but is not exactly
`SKILL.md` (`cite/skill.md`, `cite/SKILL.md.`), is never laid, listed or read. A
template eval case's `files:` never name a path under `.agents/` or `.claude/`. A run's file tools (`write`, `edit`, and each harness's bridged file tool),
and what files for it (`web_save`, a browser screenshot's `save_as`, the MCP's filed answers), refuse a path under
`.agents/`, in any case or through `..`, in both modes, and a moved project's checkpoint keeps the baseline's `.agents/`
and never carries a run's.

`definition.harness` and `capabilities.harnesses` are this server's, outside the `agentrun.v2/0` contract:
`GET /v2/openapi.json` marks each `x-agentrun-serve: "harness/1"`, beside the other properties it adds (`model/1`,
`serve/1`), and lists them in `info.x-agentrun-serve.fields`.

### OpenCode on an API-only server

An API-only server (`AGENTRUN_API_ONLY`) runs `opencode` only when both hold, and refuses it otherwise:

1. Its image holds OpenCode, sealed. The public image does not hold a sealed one. Build your own from a checkout with
   `--build-arg AGENTRUN_BAKE_HARNESSES=opencode` (a comma list: `codex,opencode`), or add it to the public image:

   ```dockerfile
   FROM ghcr.io/parcha-ai/agentrun-server:<version>
   USER root
   RUN --mount=type=cache,target=/root/.npm \
       node /opt/agentrun/packages/serve/scripts/bake-harnesses.mjs /opt/harnesses opencode
   USER node
   ```

   It adds about 205 MiB to the image (80 MB compressed). The cache mount keeps npm's download cache out of it.
2. `AGENTRUN_SERVE_HARNESSES` names it. The list is the whole offer, so name every harness the server offers:
   `AGENTRUN_SERVE_HARNESSES=pi,codex,opencode`.

A runner started apart from its server (`--no-runner`) learns from the store that its server is API-only, and holds
OpenCode to the same two rules by its own image and its own list. Give it the same image and the same list. Set
`AGENTRUN_API_ONLY=1` on it too: by that alone a runner knows not to fetch Claude Code or Codex.

Nothing is fetched at run time: the build lays OpenCode from the lock the server ships, every package by sha512, and each
claim checks it against its seal. The server never uses the `opencode-ai` beside it, or `OPENCODE_BIN`, there. OpenCode also
needs a user of its own for each run, as the image gives by default (not `AGENTRUN_RUN_USER=same`). On any other server, an
image that holds OpenCode runs that one, and an image that holds none runs the one beside the server.

### Email hook

For an install that sends mail for other people, where the host decides whom each message may go to and sends it from
its own sender, set `AGENTRUN_EMAIL_HOOK_URL` to the host's address and `AGENTRUN_EMAIL_HOOK_SECRET` to a Standard
Webhooks secret (`whsec_` and 32 random bytes in base64; one of the server's own secrets, never a run's). Set both, or
neither: one alone, an http URL off this machine (only `127.0.0.0/8`, `::1` and `localhost` take plain http), or a URL
with a user or password stops the start. Each `email_send` call of a run is then POSTed to the host instead of being sent
over the server's account:

```json
{ "kind": "email_send", "event_id": "<run_id>:<call id>", "run_id": "...", "agent_id": "digest",
  "to": ["ana@example.com"], "cc": [], "subject": "Morning brief", "text": "...", "in_reply_to": null }
```

The POST carries `webhook-id` (the call's `event_id`, the same if it is tried again), `webhook-timestamp` and
`webhook-signature` as [webhooks](#webhooks) do, under the email hook's own secret. The host answers within 15 s:

- 2xx `{"message_id": "..."}`: sent. The call answers `{"sent": true, "message_id": "..."}`.
- 4xx `{"code": "...", "message": "...", "fix": "..."}`: refused, for good. The call answers `email_send: <message>`
  and ` Fix: <fix>` when the host gives one, and the run ends `failed` in those words (`run_failed`, `details.reason`
  `refused`): it never reads `completed`, whatever its model does next.
- A 5xx, a redirect, no answer or no connection: tried once more 2 s later, under the same `webhook-id`, so a host
  sends it once. If that fails too, the run ends `failed`, `details.reason` `platform`.

With the hook, `email_send` needs no account and asks no one before a send (the host decides whom it goes to), and its
description says the host sends it. The tools that read or change a mailbox (`email_search`, `email_read`,
`email_draft`, `email_file`) have none here: capabilities lists them unavailable, saying why, and a call answers so.
`capabilities.features.email.mode` is `host` (`account` on a server with no hook). The secret is the server's alone: a
runner apart puts each send to the server, which signs it, as the launch hook's asks are.

### Harness modules

A harness is one entry in serve's harness table (`src/harness-table.ts`). Capabilities, a save's check, the runner and
the console all read that table. An owner adds harnesses with a harness module: start the server with
`--harness-module MODULE` (repeatable), or set `AGENTRUN_SERVE_HARNESS_MODULES=a,b`. A separate `agentrun-serve runner`
takes the same flag and setting, and needs them to run the module's harnesses. MODULE is a path, or a package installed
with `npm install --prefix <data>/harnesses <package>`.

A module exports `entries(builtins, kit)`, which returns new entries by id. [HARNESS.md](../../HARNESS.md) walks through
writing one, and [examples/harness-module](../../examples/harness-module/README.md) is a whole one.

An entry made without `kit` gives `label`, `steer`, `runMib`, `oneAlwaysFits`, `runs`, `onWire`, `model`, `priceModel`,
`refusal` and its `runner`, and may give `promises`; a run of it runs on its runner's `adapter(launch, extra)`, where
`launch.redact` is the run's redactor (required: it holds every key the run's claim opens) and `extra` the harness's
own options. Every
harness is admitted by the `runMib` its entry declares. A module adds harnesses and never replaces one: the built-in
harnesses' facts, offers, key rows, default models and tool names are the same with any module loaded. The start of the
server, or of a separate runner, is refused, naming the module and the id, when a module:
- gives an id that does not match `^[a-z][a-z0-9-]{0,39}$`;
- takes a name serve reserves (listed in [HARNESS.md's `id` row](../../HARNESS.md#field-by-field));
- names a built-in harness;
- names an id another module adds;
- gives an entry that is missing a member;
- names in an entry's `ownKeys` a key a built-in harness owns (`HARNESS_KEY_OWNED`);
- does not resolve.

A module's entry that gives no adapter `facts` runs on the general spec, with pi's tools: capabilities list its id on
every tool pi runs (`tools[].harnesses`) and on MCP grants (`features.mcp_client.harnesses`), so an agent on it keeps
its tool choices. One that gives `facts` runs the host tools, as the other built-in harnesses do.

A module's author proves its harness with `@parcha/agentrun-serve/conformance`: the same suite (`registerHarnessConformance`),
adapter loop (`createAdapterLoop`) and host tools (`suiteHostTools`) this repository proves its own harnesses with. An ACP
agent's module runs it on `@parcha/agentrun-harness-acp/testing`'s fake ACP agent, which needs no binary, model or key.

The harnesses a module adds are listed in `capabilities.harnesses` after the built-in ones. Each offer there carries a
`label` and `promises`:
- `resume`: `exact`, `load` or `restart`.
- `tool_gate`: `every_call`, `permission` or `config`.
- `billing`: `proxy` or `plan`.

The built-in harnesses promise `exact`, `every_call` and `proxy`. These fields are marked
`x-agentrun-serve: "harness-table/1"`.

## Decision workflows

A workflow's typed questions (its `judge`, `pick`, `sift`, `route` and `ask` nodes) run on a decision provider.
Each node makes one request for typed answers and their probabilities.

For hosted Jev, [choose the model gateway account](#jev-on-a-model-gateway). Use the `jev` provider for
Jev models on that route. Explicit Jev requests through the OpenRouter provider are refused before sending.
With automatic routing the server uses the following provider keys.

- Jev, TypeSafe's System One, through `@parcha/agentrun-jev`, answers a node that names no provider.
  Both direct and gateway TypeSafe requests default to `jev-1.16.0`. Set the node's `model` to use another version; with `AGENTRUN_JEV_ROUTE` set, only `jev-1.16.0` is taken.
  Set `TYPESAFE_API_KEY`: it is the route whose key stays out of a run's reach (below). `OPENROUTER_API_KEY` also works,
  for Jev through OpenRouter, and so does a model gateway on OpenRouter: with `AGENT_MODEL_BASE_URL` on the host
  `openrouter.ai` and neither key set, Jev runs on `AGENT_MODEL_API_KEY`.
- Parallel Decisions, through `@parcha/agentrun-decisions`, answers a node that says `provider: "parallel"`, with web
  citations as its evidence. It runs on one of two routes. With `PARALLEL_API_KEY` set, on Parallel's own API: each
  request is booked at Parallel's list price as an estimate. Without it, on Parallel's model through OpenRouter,
  `parallel/decisions-fast`, on the OpenRouter key (below): only an OpenRouter key is needed. Its citations (OpenRouter's
  `url_citation` annotations) are the same evidence, and its cost is the one OpenRouter reports. A request whose outcome
  was lost after sending is never sent again on either route: the run escalates it as interrupted. Capabilities say which
  route it runs on (`route: "parallel"` or `"openrouter"`).
- OpenRouter's Decisions models answer a node that says `provider: "openrouter"` and names its model in `model`
  (`liquid/d1`, `perplexity/pplx-decider-v1.2`, `cloudflare/clef`, `typesafe/jev-1.16`). They run on the OpenRouter key
  Jev's OpenRouter route reads (`OPENROUTER_API_KEY`, else `AGENT_MODEL_API_KEY` with `AGENT_MODEL_BASE_URL` on
  openrouter.ai), laid on the run's claim's own environment as Jev's is. That key is also the model
  gateway's, which a run's process holds. Images to them are experimental. A model that cites the web returns
  `url_citation` annotations, which become the node's evidence. A cost OpenRouter reports above 0 is booked; 0 (a model its
  catalog prices at 0) or none is unknown, never $0.
- A decision node's `images` are files of the run's `work/`, such as the pages `pdf_pages` draws: the run's process
  reads them and sends them with the request. The receipt keeps each image's SHA-256, never its bytes.
- `GET /capabilities` lists the providers in `workflows.decisions.providers` (`[{id: "jev" | "parallel" | "openrouter", available,
  reason?, note?, route?}]`, `route` on parallel), and `runJudge` is among `workflows.adapters` once any of them runs here. On the OpenRouter route,
  jev's `note` names the variable Jev runs on (`OPENROUTER_API_KEY` or `AGENT_MODEL_API_KEY`) and says that it is the
  model gateway's key.
- With no key for a provider a workflow's nodes name, the workflow saves with a `not_set_up_here` warning on
  `definition.workflow` naming the variable, and a run of it is `409 agent_not_runnable`, with `details.adapters:
  ["runJudge"]` and `details.decisions` naming each missing provider, for example `{parallel: {reason:
  "not_set_up_here", needs: ["PARALLEL_API_KEY"]}}`. A provider this server does not have refuses the save, `422`.
- Each question's receipt is a row of the run's store (`agentrun.decisions`) before its answer acts, and a resumed run
  takes an answered one instead of asking again.
- Jev's API reports token counts and no price, so each answered decision is booked at TypeSafe's published price
  ($0.042 per million input tokens; output tokens are free) as an estimate, and the run's `cost.usd` is its decisions'
  sum, with `basis: "estimate"`. A decision whose cost is unknown (no token counts, the OpenRouter route, or a call that
  failed after it may have been sent) keeps its receipt's cost `null`, and the run's reads `null`, never `0`.
- A run gets only the TypeSafe and Parallel keys it needs ([Safety](#safety)): a workflow's decision providers',
  Parallel's where its `web_fetch` or `web_search` resolves to Parallel, and TypeSafe's where one of its web tools is
  the run's own ([Search and fetch](#search-and-fetch): `web_fetch` wherever it runs, `web_search` except a harness's
  own search inside its CLI, as on codex or claude-agent). The runner's claim reads them from the store and lays them
  on the claim's own environment, the one the run's tools and decision providers read, a fresh object for each claim,
  so no run sees another's. No program the run starts inherits them: a run process's environment has every key-shaped
  name removed, and the run's shell environment is fixed. On the OpenRouter route Jev's key is also the model
  gateway's key, which the claim holds for its model nodes.
- `TYPESAFE_API_KEY` and `PARALLEL_API_KEY` are among the secrets the launcher hands the server over its pipe, so the
  server holds them out of its own environment too. Neither is ever among the secrets a run's process gets over its own
  pipe, which are its tools' environment: the runner's claim is their only way into a run.

## Archiving

Archiving an agent made here or a run hides it and keeps everything of it; [purging](#purging-a-run-or-an-agent-made-here)
removes what it was given and did, its cost kept, and an agent made here is purged only once archived (an agent another
system owns is [deleted](#deleting-an-agent-another-system-owns), and is never archived here). These routes are this server's own, outside the `/v2` contract, like `GET /runs` and an agent's
revisions; capabilities list them in `features.archive`.

- `POST /v2/agents/{id}/archive` hides the agent and its runs from `GET /agents`, `GET /runs` and
  `GET /agents/{id}/runs`; `POST /v2/runs/{id}/archive` hides one run. `.../unarchive` shows them again. Each is
  idempotent (archiving again keeps the first time), takes no body, and answers what it changed.
- Archiving an agent turns off every trigger that runs as it (a `start_run` of it, a `message_run` to one of its
  runs) with the archive, in one write: `disabled: {reason: "agent_archived", detail}`, and the answer lists them in
  `triggers_off: [{id, name}]`. From then no firing starts a run of it: one that comes due anyway (waiting on its
  `max_active_runs`, or on a retry) is `skipped`, "The agent <name> is archived.". While it is archived, a trigger made
  on, turned on or aimed at it is `409 agent_archived`. Unarchiving turns none on: its answer lists those still off, and
  `PATCH /v2/triggers/{id}` `{enabled: true}` turns each on.
- Each list takes `archived=true` to list only archived ones (`false`, the default, lists the others).
- Every read by id still answers, with `archived_at` (null when it is not archived; a run's is its own, else its
  agent's): `GET /agents/{id}`, `GET /runs/{id}`, its timeline and its files. `/usage` still counts archived runs: the
  spend happened.
- A new run of an archived agent is `409 agent_not_runnable`, saying it is archived (`details.archived_at`); a run
  already going when its agent is archived keeps going.
- The store keeps an archive as `archived_at` on the agent's or the run's row, null when it is not archived.

## Purging a run or an agent made here

An owner must be able to delete what a run read. `DELETE /v2/runs/{id}` purges a run that is not live; what it cost
stays in every total.

| Purged | Kept |
| --- | --- |
| Its launch record (input, prompt), journal and timeline, messages and commands, outputs and files, the answers kept under its idempotency keys, its folders (here, and its own folder on an Archil disk; the disk is kept), its settings, its labels and summary, its agent's grades of it, and its kept learning's content | Its row, as its tombstone: id, agent, state, how it ended (a code), started and ended, `cost_usd` (an upper bound when that is all it has), its paid tools' cost, its purge time, how its learning ended (for `/stats`), and the spend figures `/usage` and a cap read from its journal, its `GET /runs/{id}/usage` answer (below), and the intervals of the computers it made (each a provider's id and its times). Its metrics keep their figures alone: counts by tool name, the effort and the cost basis, no grader's words, call arguments or results |
| Its kept learning's turn and proposal | Each kept learning row as a link alone (the run's and its learning run's ids, its state): `/usage`'s learning line reads it, and it keeps its learning run out of every run list |
| What a promotion record copied from it: a check's or an audit's disagreement's input, answers and the grader's words, and the words a hold's reason quoted from them | The record's decision, numbers and run ids, the run's among them |

- Every route of a purged run is `410 purged`, `details` its tombstone; no run list shows it. `/usage`, `/stats` and
  the spend a cap reads are as they were. A second `DELETE` is `204`; a run never here is `404`.
- Its usage is a billing record, so it outlives the run's content (`runusage/8`). The purge keeps the run's
  `GET /v2/runs/{id}/usage` answer as it read at the purge, on the tombstone's metrics: its figures, codes, the
  names on its lines (a model, a provider, a charger), times, and a vendor's ids for a browser session or a computer;
  no prompt, input, call arguments or results, or file name. The route answers it with `200`, `purged: true` and
  `purged_at`, by `DELETE /v2/runs/{id}` and by an agent's purge alike. It lives as long as the tombstone: no sweep
  removes one. It is `410 purged` only for a run purged with nothing kept: one purged before this server kept it, or
  one withheld (its usage `403`) at its purge.
- The runs made from it are purged with it, each a tombstone: its audit's shadow run, the replay runs of its input,
  and a learning run its kept learning names. A replay or a shadow run a check or an audit starts while the `DELETE`
  runs holds it: `409 run_not_final` naming that run, the run not purged, and the next `DELETE` purges both. Once the
  run is purged, no replay or shadow run of it is started.
- If a run negotiated `live_usage_v1`, its usage must also be final. A run purge checks every run made from it,
  and an archived agent purge checks all affected runs before cleanup. A `409 run_not_final` with
  `details.reason` set to `usage_not_final` lists `details.runs` and `details.missing_sources`. Late charges can
  still arrive. Retry the DELETE when `GET /v2/runs/{id}/usage/live` reports `final: true`.
  On an API-only server, erasing an externally owned run can still proceed immediately. A host that needs
  the final bill should wait for it before erasing the run or deleting the external agent.
- A live run (queued, working, waiting on a person or an approval, or held by a runner), or a live run made from it,
  is `409 run_not_final` (`details.runs`), nothing purged: cancel it first. A run that ended and takes a follow-up
  (idle), or that a person stopped, is not live. Such a run reads idle a moment before its runner writes it ended: a
  `DELETE` then waits for that, up to 30 seconds, and purges it.
- A message, a trigger's message or a grade sent to the run while its `DELETE` runs waits for it, then is `410 purged`:
  nothing opens the run again or keeps a grade of it under its purge.
- With Archil placement or a regional key enabled, Serve checks every agent that owns a disk named by
  the launch. If any owner belongs to another workspace, deleting the run or its agent stops with
  `403 forbidden`. Serve keeps the launch record and leaves the remote folder untouched. Ask the server
  operator to verify disk ownership and correct the workspace assignment before resuming the deletion.
  An older launch that named a disk by ID alone uses a current owner's region in preference to a removed
  owner's record. A removed owner's record still identifies the account when no current owner remains.
- `503 unavailable` while its folder on an Archil disk is not deleted there yet: the run is not purged, and the next
  `DELETE` finishes it, as it finishes a purge that stopped part way (its purge time is set last).
- On disk. On both stores the purge deletes or blanks the rows above; what the database files keep differs.
  - **SQLite:** every store connection writes with `secure_delete` on, which zeroes the bytes a write frees, and a run's
    or an agent's purge checkpoints the WAL once it commits. So the purged content is in neither `store.sqlite` nor
    its `-wal` after the `DELETE`. A checkpoint another connection holds back leaves the store's scrub marker
    (`store.sqlite.scrub`), and the next start's scrub truncates the log before it serves, a crash in between
    included. Copies outside the file are out of scope: backups, snapshots, the filesystem's own journal.
  - **PostgreSQL** (not closed): a purged row's old version stays in its table as a dead tuple. `VACUUM` (or
    autovacuum, on its schedule) only marks its space reusable; the bytes stay in the data file until a later write
    overwrites them. `VACUUM FULL` rewrites the table into a new file (under an exclusive lock), and the old file's
    blocks go back to the filesystem unwiped. Postgres's own WAL and its archived WAL keep the old values until they are
    recycled or expire, and backups keep them for their retention.
- Its agent's other runs, and what the agent learned from them, are kept. The run's own learning rows go in the purge's
  transaction: each line it added to `corrections.md`, each learned workflow version it wrote (a person's approve of one
  goes with it, being still its text; a person's retire or restore of one stays on the version that comes back), its
  grades, and the promotion records and audit rows of the workflow versions it alone wrote. Its saves stay as facts with
  no words (a version, its id and its merge key, so the run never merges again), and a person's save that changed only
  its text loses its words too; no other save names a file or workflow only it wrote.
- The purge is a save of the agent's learning (the host's, which the log never shows). A write computed before it (a
  person's edit, a run's merge) is computed again on what the purge left, so none writes the purged text back. A run of
  the agent that read its learning before the purge (its seed) has its learning dropped at its end, nothing written
  (`learning.reason` `purged_since_seed`): the purge changed what it started from, so a file it gives back unchanged
  can't be told apart from the purged run's. When the purge is there as the run ends, its compile turn is not asked and
  costs nothing; a round with an owner's correction still asks its turn, and the merge decides, as it does for a purge
  that lands during the turn. A promotion, audit row or grade written after the purge for what it took
  (a check of the run's workflow version still replaying, a grade of the purged run) writes nothing. So the log and a
  workflow's revisions leave it out, and `GET /runs/{id}/learning/diff` is `404`. A workflow it revised goes back to the
  version before it, so another run's champion keeps serving; one it wrote new is gone, its file reads `404`. A read at
  an older version id (a champion by its digest, an SDK receipt's pinned save, a later merge's diff) reads the rows as
  they are now, so it never serves the run's text. A second `DELETE` does this again and finds nothing left.
- It takes the owner's session (the password sign-in, or the console on a server bound to loopback) or the API token;
  any other console session is `403 forbidden`, no credential `401`. An [API-only](#api-only) server purges a run of
  any agent with its token, as it deletes or purges the whole agent.

An agent made here is purged the same way once archived: `DELETE /v2/agents/{id}`. Its revisions' content, name and
description, learning, triggers, saved sign-ins, own computer, disk and folders go, and each of its runs is purged.
Its row stays as its tombstone (id, archive and purge times): every route of it is `410 purged`, and no list shows it.
Not archived: `409 agent_not_archived`. A live run of it: `409 run_not_final`. Purging one agent touches no other.
An unarchive or a write to it sent while its `DELETE` runs waits for it, then is `410 purged`; after a purge stopped
part way, each is `409 agent_not_runnable` until a `DELETE` finishes it.

## Deleting an agent another system owns

An agent made by an inline run (`POST /v2/runs` with `external`) belongs to the system that sent it, which may have to
delete what it sent. `DELETE /v2/agents/{id}` deletes such an agent whole, in three steps, each done before the next:

1. The agent refuses new runs: its `archived_at` is set (only this delete sets it on such an agent, whose archive route
   is refused) and its triggers are turned off in the same write, so the refusal outlives a restart. From then a run of
   it, an inline run of its reference, a trigger's firing, an SDK run and a message that would open one of its finished
   runs again are `409 agent_not_runnable`, saying it is being deleted; so is a new trigger of it (off too), a trigger
   moved to it or one of its turned on, and a write to its home or its learning (a home file's write or delete, a
   corrections.md edit, a learned workflow's approve, retire or restore, a run's grade, a replay). Such a write sent
   while a `DELETE` runs waits for it, then finds the agent gone (`404`), so none lands after its learning went. Each of
   its runs still going, its learning runs included, is cancelled as `POST /runs/{id}/cancel` cancels it, and the
   delete waits until every one has ended.
2. Its learning is deleted by the learning module: every learning row of the agent (its corrections, workflows, saves,
   promotion records, grades and audit rows).
   It refuses while learning work of the agent is in flight: `409 learning_busy`, naming
   that work in `details.runs`.
3. The rest: its triggers (and what each registered at its source), its saved sign-ins (and each object at its vendor),
   its own computer, its Archil disk, each run with everything kept of it (its journal, launch record, messages, origin,
   live view, channel posts, kept learning, files and scratch folders, and the answers kept under its idempotency keys;
   a request still at work under a key when its run went keeps no answer, so a key never replays a deleted run),
   its revisions and the agent. A run whose launch named an Archil disk (`archil_disk`, the caller's) kept its folder
   there, under the agent's own folder: that folder is deleted on the disk, and the disk and everything else on it are
   kept; a disk Archil says is gone has nothing left to delete. Shared things are kept: MCP servers, keys, paired computers and uploads. What the agent owns elsewhere is
   deleted there before the record here that names it (a trigger's registration and its settings before its row, a
   sign-in's object at its vendor before its tombstone, the disk at Archil before it is forgotten, a run's folder on a
   disk its launch named before its launch record), so a failure or a crash never leaves one with nothing here to reach
   it.

`204` once it is gone; a second `DELETE`, or one of an unknown agent, is `404`. `409 runs_in_flight` (a run did not end
within 30 s, or only its application ends it, as an SDK run), `409 learning_busy` and `503 unavailable` leave the agent
refusing runs: send the `DELETE` again. `503` says which thing it owns elsewhere is not deleted there yet: a trigger's
registration (Composio failed), a saved sign-in (its vendor failed), its own computer (its provider has not deleted it),
its Archil disk (Archil failed or was not reached, a run of another agent is on it, or Archil is off on this server
with a disk still stored on the agent: turn Archil on again first), or a run's folder on a disk its launch named
(Archil failed, a computer still holds the folder, or Archil is off), or a trigger that reached the agent after the
delete removed its triggers (the next `DELETE` removes it, its registration upstream first). A delete stopped
part way (a crash) is finished the same way: every step is safe to do again.

With Archil placement or a regional key enabled, a launch disk owned by an agent in another workspace
stops step 3 with `403 forbidden`. The agent stays closed to new runs and its launch record stays available
for cleanup. Have the operator verify disk ownership and correct the workspace assignment before retrying.

## The console

Open the link the server prints, once, in a browser. `/` is the console (`apps/console` in the repository), on the
server's own origin, under a CSP that allows that origin only, but for the provider icons on the Keys page (below):

- **Mission Control**: the store's counts, imported history, analytics and the latest runs, available before the first
  server-run agent and without a model-provider key. Its introduction is dismissible. Connect agent and Query use
  the coding-agent selector; the page refreshes when you return from your coding agent.
- **Agent Factory** (`#/factory`): a kanban of sessions reported to this server, including parallel runs of one agent,
  reported active child conversations, an audit's shadow run while it runs, and sessions without a repository. Waiting, Working, Needs you and Unknown
  describe execution; a completed run does not prove that its GitHub change passed checks or merged. A card's name opens
  its session in a panel over the board (`#/factory?session=<run id>`): the run's own live view, where its question is
  answered, a tool call allowed or denied, a working run steered, a follow-up asked and the run stopped or cancelled,
  with the board still in place under it. A session that waits on a person names the step on its card (**Answer**,
  **Review**); a card's run label and the panel's **Open run** lead to the run's own page. The board reads again as
  soon as something done in the panel is read back. The address also keeps the filters (`repo`, `control`), so a
  reload, a link and the way back from a run open the same board. GitHub links come from launch or trusted trigger
  provenance. Native connector health and missing SDK freshness are explicit; observed sessions do not acquire controls
  here: the panel offers what the run's own page offers, and an SDK's or a connected CLI's session has no message box
  and no stop.
  Archived active runs remain visible, imported history is excluded, and ended attention is separate from active counts.
  The board refreshes every ten seconds after a read settles. It reads bounded pages and offers **Load more** with
  partial-coverage counts; failures preserve the last-known cards with a stale notice.
- **Agents**: **Build** opens a description composer and local starter templates; **Connected agents** lists definitions,
  with archived ones behind **Archived**. Build, edit and run actions share the remembered coding-agent dropdown,
  including **API playground**. Choosing a template prepares its full definition without creating or running it.
  Each agent opens an overview beside its runs, versions and supported workflow, learning and analytics tabs.
- **Learning Dojo** (`#/dojo`): learning across connected agents, read from this server. It shows each agent's
  corrections and learned workflows, workflows waiting for review, and recent changes with their source runs. Open an agent's
  Learning tab to inspect its knowledge, enable learning, or review a pending change. Counts say when a read is
  incomplete; missing results are not shown as zero.
- **API playground**: create an agent with `POST /v2/agents`, edit its definition with
  `PUT /v2/agents/{id}/definition`, query runs with `GET /v2/runs` (or one agent's runs), or start a run on the revision
  you pick and follow it live. Query links retain the agent, state and archive filters. Build descriptions and
  templates carry into the editable create request. Edits preserve other configuration and use `If-Match` (412 when
  another revision came first). Definition management does not require a model-provider key. The existing detailed
  editor remains available at `#/agents/{id}/edit`, including making an older revision current.
- **Runs**: every run, newest first, filtered by agent and by state, archived runs behind **Archived**; the address
  keeps the filters. A run's page follows `GET /v2/runs/{id}/timeline` with a long poll, sends messages (an answer while
  it waits on `ask_person`), stops or cancels the run, shows its files and a workflow's graph, and has **Archive** or
  **Unarchive**.
- **Settings → MCP servers**: add a remote MCP server (its name, address and credential: none, a bearer token, headers,
  or **Sign in** with OAuth), **Preview** its tools and protocol, then **Save**; each saved one with its tool count and
  its credential's state, **Refresh**, **Change** (a credential left empty keeps the saved one) and **Delete**. An
  agent's Tools step lists each saved server's tools; a box ticked grants `mcp:<server>/<tool>`.

A run that reports learning also has a **Learning result** panel: the outcome, the corrections and workflow it kept,
the checks' problems, and the seed and merge revisions. Its changed
files remain available beside the result. The agent's Learning tab refreshes after returning to the console and
while visible, without replacing an open edit or review.

The visibility API uses `GET /v2/runs?scope=active` and `scope=review` (also on an agent's runs route), with `limit`
and opaque `next_cursor`. Scope is filtered before pagination; cursors are tied to the scope and agent filters.
Do not combine scope with `status` or `archived`. Scoped summaries add `factory` source/control, observation,
activity, GitHub provenance and reported-child metadata. A lifecycle version captured inside each run snapshot
orders overlapping observations across the two scopes. A run's summary is built once per change of the run and
kept on its row, as the runs list keeps its items, so a refresh builds no view of a run that has not changed;
only who observes the run and its computer are read at each request (a computer's read opens the run's journal
only for a desktop or phone that is up, or a computer held for its owner). GitHub provenance is what the server
saved of the delivery that fired the run, never a payload tag found in its input; a run started before servers
saved it (0.1.0-beta.39) shows no GitHub link. An online connector is transport health, not a heartbeat for each
session. These reads add no scheduling, branch-writing or merge authority.

Its files (`index.html`, and Vite's hashed files under `/assets/`) are public and hold no data: everything it shows
comes through `/v2`. With accounts on (the default) the console asks for the owner's password
([your password](#your-password)) and the browser holds the owner's session cookie; a `?token=` link sets no cookie: the
token is for scripts and the CLI. With `AGENTRUN_ACCOUNTS=0`, the printed link (`/?launch=<code>`, a code each start
makes at random) gives the browser a console session: a cookie (`HttpOnly`, `SameSite=Strict`, `Path=/`, and `Secure`
when `X-Forwarded-Proto` says https) whose value is an id made at random and kept by the server, and sends the browser
to the same address without the code. Nothing about it is derived from the API token, and a `?token=` link sets no
cookie there either, so the token alone never holds a console session (and so never writes a secret, below). The
session lasts until the browser closes or the server stops; the next start prints its own link. Without it, the console
says to open the link. Either cookie takes the place of `Authorization: Bearer` on
`/v2`: for a `GET`, and for any other method only when the request's `Origin` is the server's own origin
and its body is `application/json`, or, on a `PUT` or `POST` to a route that takes bytes (`PUT /v2/files/{id}`,
`POST /v2/files`), of any content type. A request that sends an `Authorization` header is checked on that header alone.

The repository's `pnpm install --frozen-lockfile && pnpm run build` builds the console (`apps/console`) first, and the server's build copies it
into `dist/console`; the image always carries it. A server built without it answers `/` with a 404 that says so. `/console/`
(the console's address before) and `/setup` and `/sign-in` (the old page's, which the printed setup link still names)
send the browser to `/`, which keeps a link's `#code`.

## Your password

AgentRun Server is for one person, who signs in to the console with a password (`AGENTRUN_ACCOUNTS=0` turns this off). With
no `AGENTRUN_PUBLIC_URL`, listening on loopback (the default), the start prints `Set your password: <url>/setup`, and the
first visit sets it, 12 characters or more. With a public address, or listening on any other address (`0.0.0.0` in the
image, a LAN address), the start prints `Set up this server: <url>/setup#code=<code>`, and setup takes that code (or the
token, in the code field or as the Bearer): anyone who reaches the port could otherwise set the password first. A code
works once and lasts 30 minutes. `POST /v2/setup/code`, with no credential (the console's **Get a new code**), prints a
new one to the log when the last is expired or spent and keeps one still good, so this request never voids a link
someone holds; it answers `{printed, expires_at}`, never the code, and 403 once the password is set, while it is being set, or where setup
takes no code. A restart prints a new code too. The server keeps a scrypt hash of the password, never the password, in `DIR/owner.json`, and signs its
session cookies with the key in `DIR/.session-secret`; both are 0600, and no run reaches either. A session lasts 30 days.
**Sign out** (`POST /v2/auth/sign-out`) signs out this browser: its session is revoked on the server (a copy of its
cookie stops working too) and its cookie cleared, and every other browser stays signed in. **Sign out everywhere** (`POST /v2/auth/sign-out-everywhere`) ends every session on every browser and phone,
this one too.

Sign-in tries are limited, and never for good. Each address (an IPv6 one by its /64) has ten tries in 15 minutes; past
them each next try waits a second after the last, twice that the time after, never more than a minute. The whole server
takes 100 wrong passwords in 15 minutes; past them every try, from any address, waits the same way after the last wrong
one. A refused try is a 429 that says how long (`retry-after`, `retry_after_ms`). The limit counts up to 10,000 addresses
at once; a new one past that is held by the server's budget only, and no address counted is ever dropped to make room.
Behind a proxy every visitor would be the proxy's address, so one guesser would hold the owner too: set
`AGENTRUN_TRUSTED_PROXIES` to the proxy's addresses or ranges (comma-separated, or `loopback`, `linklocal`,
`uniquelocal`), and a request from one of them counts under the client its `X-Forwarded-For` names (the nearest address
that is not itself a trusted proxy). Unset, that header is never read. A trusted proxy only changes which address a
sign-in try counts against, never who the request is: `X-Forwarded-For` signs no one in, and the whole server's 100
wrong passwords still hold. So with a wide setting such as `uniquelocal` (10/8, 172.16/12, 192.168/16 and fc00::/7; the
VPS installer's tailnet mode sets it, since `tailscale serve` reaches the server through Docker's private bridge),
anything on those ranges that fakes the header, an agent's Docker box among them, can only spread its tries over more
addresses. The owner's first sign-in of a start (the
right password) that comes with `X-Forwarded-For` from an address the server doesn't trust is logged once, with that
address (`event=forwarded_untrusted peer=<address>`; a server from a release after 0.1.0-beta.32). Only the right
password logs it, so the address is the one that carried the owner's own request: behind a proxy, the proxy's.
`render.yaml` leaves it unset, as Render publishes no address for its proxy: after a deploy, sign in, read the
`forwarded_untrusted` line in the service's Logs, and set `AGENTRUN_TRUSTED_PROXIES` to that address (or its range,
when Render's proxy reaches the service from more than one; sign in again after a redeploy to see whether it moved).

Forgot it: run
`agentrun-serve reset-password --data DIR` where the data directory is (`docker exec agentrun node
/opt/agentrun/packages/serve/dist/cli.js reset-password --data /data` in the image). It clears the password and signs every
browser out, and the next visit sets a new one. The token works for scripts and the CLI either way.

A browser's writes must come from the server's own origin. Serve the image on another address or port behind a proxy, and
set `AGENTRUN_PUBLIC_URL` to the address people open. Behind a proxy every sign-in comes from the proxy's address, so the
limit is one for everyone: ten wrong tries in 15 minutes, from anyone, keep the owner out until the window passes (the
token still works for scripts meanwhile). Serve it over https where you can: on plain http a browser sends the session
cookie to every server on the same host name, whatever its port, so another app on that host could read it.

## Importing your sessions

For completed history on another machine, use **Connect agent → Another machine** with **History only** scope.
The matching source connector previews the selected project and runtime, then uploads only with the source
operator's approval and a destination owner grant that permits history. It starts no execution worker or paid task.
See [the remote history guide](../../docs/native-agents.md#import-selected-history). Imports remain history, not live
connections or automatic learning.

The separate local-store CLI importer below requires an approved maintenance window. Verify the source machine,
this server's actual data directory, store configuration, seal key and supervisor without exposing credentials.
Preview the scope with a dry run and inspect active work before stopping the existing server and runners through
their supervisor. Import into the same store, then restart and verify that service, including after an import failure.
Never bypass the store lock. This local-store operation has no server endpoint that reads sessions from the browser's
machine; importing into a different local store does not populate a remote console. Build, edit, run, query and
connection handoffs use the shared coding-agent selector and target this server's matching skill, MCP endpoint and API.

`agentrun-serve import --data DIR` reads the Claude Code, Codex, pi, OpenCode, Copilot CLI and Cursor CLI sessions in your own home
(`~/.claude/projects`, `~/.codex/sessions`, `~/.pi/agent/sessions`, `~/.local/share/opencode`, `~/.copilot/session-state`, `~/.cursor/chats`) into the data directory,
once. Each project folder becomes an agent, with its
CLAUDE.md or AGENTS.md and its skill folders, and each session becomes a run you can read but not continue. Nothing leaves
this machine, and the values of key-shaped environment variables are cut out of what it writes. Run it again and it takes
only what it has not taken already. Sessions written in the last 10 minutes wait for the next import.

A run's cost is what its source recorded (Claude Code's, pi's and OpenCode's). A session its source did not price, such as a Codex or Copilot CLI
session, keeps the model catalog's estimate for its tokens beside an unknown cost, and every place that shows a run's
cost reads that estimate, as an estimate: the run (`cost.usd`, basis `estimate`), its usage row, `GET /stats` and its
analytics, and `GET /usage`. A session on a model the catalog does not price stays unknown. Cursor keeps no tokens or
cost on the machine (its usage is on Cursor's server): a Cursor run's requests are counted, and its tokens and cost stay
unknown.

- `--dry-run` lists what it would import and writes nothing.
- `--from claude-code,codex,pi,opencode,copilot,cursor` picks the sources.
- `--include-deleted` also imports the sessions of project folders that no longer exist, such as a git worktree you
  deleted. Each such folder is still its own agent, with no instructions or skills to read.
- `--all` keeps those too, as well as sessions of temporary folders and sessions with no message of yours.
- `--verbose` lists each file it leaves out, and why.

The dry run and the import both end by counting what they left out, by why, with the flag that brings each kind in:

```
left out: 84 sessions from folders that no longer exist (--include-deleted imports them too)
left out: 2 sessions still being written: they come in next time
```

## A run's life

1. `POST /agents/{id}/runs` starts the run in the store (`startRun`): one transaction writes a `queued` run, pinned to the
   agent's revision, with its launch record (the request, checked and resolved once, its model included). No process
   starts for it. The run's id is the request's `run_id` when it sends one, else a UUIDv7 the server makes.
   A caller that needs the id before the run exists (a host that queues runs and
   records the id before the launch) mints a UUIDv7 and sends it as `run_id` on `POST /agents/{id}/runs` or `POST /runs`.
   It is lowercase hex, version 7, variant `10`, its time any time in the past and at most 5 minutes ahead of the
   server's clock; anything else is `422 input_invalid` at `run_id`, and nothing is made. An id a run already has is
   `409 run_exists`, unless the same `Idempotency-Key` and body ask again, which answers the first create; the same key
   with another `run_id` is `409 idempotency_mismatch`. The id is reserved in the store before anything is prepared
   under it (its held files, its Mode 2 folder), so a second create asking for it while the first is still being made,
   on this server or another on the store, is refused before it prepares anything: `409 idempotency_in_progress`
   (retryable) under the first's key and body, `idempotency_mismatch` under its key with another body, `run_exists`
   otherwise. A reservation a server left when it went down mid-create is taken over after 10 minutes.
   `GET /capabilities` says the server takes the field (`features.caller_run_id`).
   A caller that lost a create's answer reads what its `Idempotency-Key` holds without sending the create again: the
   same route with `AgentRun-Replay-Only: true` and the key (`features.replay_only`). It reads no body and starts
   nothing: `202` with the kept answer or the run the store started under the key (`input` null, and none of the
   create's launch secrets), else `409 idempotency_in_progress` while a create under the key is at work on any server on
   the store (each keyed create marks itself in the store's settings from before its body is read until it answers), else
   `404`. A mark the store refuses to write is logged and the create goes on unmarked; one it refuses to remove counts
   for 10 minutes at most.
2. A runner (by default the one beside the server) claims the `queued` run for 30 s and renews the claim every 10 s. At
   the claim it opens the run's folder (`DIR/disk/agents/<agent>/runs/<id>/work`), reads the launch record and picks
   the run's loop: a workflow revision runs on the workflow loop, a learning run on the learning loop, and every
   other harness (pi, claude-agent, codex, opencode) on the adapter loop. Each loop writes the run's journal in the
   store, behind the claim's fence: a write under a claim the run has moved past is refused. A message, stop, cancel,
   raise or approval is a command row in the store, which the run's runner reads and applies.
   - An agentic revision runs as the root agent: its instructions and skills, its model, and the tools it names of the
     workspace's `read`, `write` and `edit`, and `ask_person`, which ends the turn; the timeline then shows a `waiting`
     row, and the run is `input_required` and `waiting`, with no runner holding it, until a message answers it. `bash`
     is bound only where the run has a shell ([computers](#computers)): in a computer that mounts the run's folder, or
     on Archil's serverless exec in Mode 2; in Mode 1 a run with no such computer has the file tools alone. The run is
     `queued` until its first message shows. The timeline is read from the run's journal. When the turn ends on the
     agent's answer, the loop writes the run's end and the runner releases the claim. A model error ends it `failed`
     (`run_failed`). A turn the model ends of its own accord with no answer (on pi, a last message with no text and no
     tool call; on the other harnesses, a turn with no text at all) is not one: the
     server asks the same session once to go on, a message of its own on the timeline ("Your last turn ended without an
     answer. If the task is not finished, finish it with your tools first. Then reply with your final answer."), sent
     only once the turn is over, so every tool call's result is in the history the model reads it with, and booked
     under the run's cap like any turn. When that turn gives no answer either, the run ends `failed`: `run_failed`,
     `details.reason` `no_answer`, never `completed`. The output schema's retry is never sent for an empty answer. A run
     told to wrap up near its cap is asked for its answer alone, with no new work, while the cap has room for one more
     step and an answer; with no room, or when it says nothing again, it ends `completed`, `stopped_for` `budget`. A turn
     whose cap leaves no room to ask, one a person stopped or cancelled, one its harness halted or failed, and a run a person or a
     trigger has written in since its input (a follow-up, a steer, an answer to its question, a trigger's message: a
     CLI's `/compact` shows nothing by design) are not asked, and end as they did. A run is asked once: a later claim
     that finds the continue's turn ended on the record never asks again, nor does one that finds the run told to wrap up. A host that bills a run on what it delivered maps this end to no
     delivery. A run whose `max_cost_usd` cannot buy its next request is paused, `input_required` and `waiting`
     with `pending.kind` `budget`; one its cap refuses for a reason no cap fixes ends `failed` (`spend_cap_reached`,
     [below](#spend-cap)). A
     provider's content filter stopping the answer ends it `failed` with `moderated` on every harness, saying so in plain
     words ("The model provider stopped this answer (its content filter). Rephrase the request, or try another model.");
     the Timeline's error row keeps the harness's own words for the stop: pi-ai's on pi ("Response incomplete:
     content_filter", say), the kernel's on claude-agent and codex ("content_filter: the model provider stopped this
     answer"), never the provider's own. On claude-agent and codex the session's model proxy reads
     the provider's stop and ends the turn at once, so the CLI never asks for the refused answer again.
     A stop sent while the run still reads `queued` (a message sent to it not yet in its timeline) waits, up to a
     request's deadline, for that message to show, then stops the turn as it stops any working run.
     A stopped run can be continued: a follow-up starts a fresh turn on the whole history, and the turn the stop cut is
     not replayed. A cancelled run cannot: a message to it is `409 not_continuable`, and its `next_action` is to start a
     new run of the agent.
   - A workflow revision runs on the workflow loop, which drives the server's durable workflow task (src/workflow/task.ts) on the run's journal
     (keyed by the run's id): its model nodes (`agent`, `decide`, `extract`, `report`) on the run's model, with the file
     tools each node names, and its typed questions on Jev or Parallel ([decision workflows](#decision-workflows)). A
     workflow that needs code or a tool call this host does not run is not saved here (`422`). The run is `queued`
     until a runner claims it, then `working`. When the workflow ends, the loop writes the run's end from its outcome:
     a complete run ends `ended`, an escalated one `ended` with the outcome `escalated`, a refused or failed one
     `failed`, a cancelled one `stopped`.
3. The run's end is one commit: the run's state, its cost and a summary (an agentic run's answer; a workflow run's
   completed nodes, then where it failed or escalated) are written with the journal's end entry, so there is nothing to
   carry back afterwards. Its last page says `final`. v2's `cancelled` is the store's `stopped`; a workflow that
   escalated ends `completed`, its work done and waiting for a person's review: `error` is null and `review` is
   `{kind, node, reason, at}`, in the run and in the lists. In this release `kind` and `node` are always null: the
   store keeps only the escalation's summary (`reason`) and the run's end (`at`). Every other run's `review` is null.
   `GET /v2/stats` counts it in `needs_review`, never in `failed`.
4. A server that starts again adopts nothing: runs are claimed, not supervised. A run whose runner stopped or lost its
   claim writes nothing more; once the claim lapses another runner claims the run and resumes it from its journal,
   and a model request the stop cut is sent again. A run waiting for an answer has no claim and waits until a message.

An `Idempotency-Key` answer is kept in `DATA/.idempotency.json` for `limits.idempotency_ttl_s` (a day), saved once the
work is done and before the answer is sent, so a retry after a restart gets the first answer; a server that goes down
between the work and the save loses it, and a save that fails still answers. A run create's key is also kept with its
run in the agent store, written with the run itself, so a retry after any restart, or after that day, gets that run (as
it is now, marked `Idempotent-Replayed: true`), and another body under the key is still `409 idempotency_mismatch`.
The file keeps no request body. A message's key is kept with its command in the agent store too, for seven days on a hosted
(API-only) server. A key's fingerprint is an HMAC of the body under a key derived from the seal key. A
trigger create's answer is kept as a read answers it (a composio trigger's sealed config as `"[sealed]"`); every other
answer, a run's input among them, is kept and replayed as it was. A record an earlier server wrote with the body itself
is rewritten at the start, and the log says how many.

On Postgres (`AGENTRUN_STORE_URL`) the store keeps these answers, so every server on the schema replays them, and so does
a server started on an empty data directory. A keyed request first writes a pending row for its key. Another request
under the key, on any server, gets `409 idempotency_in_progress` until the first answers. If the first server goes down
mid-request, the row stops holding the key 30 seconds after the server's last renewal, and the next retry does the work.
A run create, a pause or resume, an SDK run start and a guarded message write their own receipt with their effect, so a
retry after such a crash still answers what was done. Other routes do the work again, as after a restart without the
answer. Each start imports the file's answers that are still within the window: a live answer or a request at work in
the store wins, a pending row whose lease ran out gives way to the file's answer, and an answer naming a run or agent a
delete forgot is not imported. The server still writes the file, so a rollback to
a release that reads only the file replays the same answers. If that release purges a run or an agent, the next start
of a newer server forgets the store's answers that name it.

A completed agentic run's `result` is `{output: null, final_answer}`; a completed workflow run's is
`{output: <the workflow's output>, final_answer: <terminal report or null>}`. A report or prose artifact writes
`report_markdown` in the completed task. The run read serves that text even when `output.path` selects a different
value. A prose artifact's `path` creates no workspace file. When an agent reaches the model's output limit, the runner can ask
it to continue up to twice per run, in the same session and within the remaining budget. Each new request is billed
normally. The runner joins the fragments before checking the output schema and serving `final_answer`.

If the answer is still cut, the result includes `cut` with `reason: "output_limit"`, `output_tokens` for the last cut
(null when unknown) and a message. If no text was produced, the run fails with `run_failed` and
`details.reason: "output_limit"`. A spend cut stops immediately with `details.reason: "cap_cut"`.

Every completed run's `result` also has `artifact` (`x-agentrun-serve: "artifact/1"`): `{main, embeds, problem}`, the
deliverable a console shows first. What names it travels with the agent, never a guess from a file's name:

- An agentic agent's `output_schema` may name, in the root keyword `x-artifact`, one string field: a root property, or
  one under object properties named with dots (`film.path`), never one inside an array. A Markdown string
  (`contentMediaType: "text/markdown"`) is the report itself; any other string is the path of one of the run's files
  (`"x-artifact": "video_path"` with `video_path: "media/launch.mp4"`). Without it, the first Markdown field is the
  report, and a schema with none names nothing (`main` null: its fields are the answer). A save refuses an `x-artifact`
  that names no string property (`422`, field `definition.output_schema.x-artifact`).
- An agent with no `output_schema`: its `final_answer` is the report (`field` `final_answer`).
- A workflow: its terminal artifact node's file (`field` `artifact`), else its report or prose artifact
  (`field` `final_answer`).

`main` is `{kind, path?, content_type?, size_bytes?, field, title?}`: `kind` is `report`, `html`, `video`, `audio`,
`image`, `pdf`, `slides` or `file`, read from the file's extension; `path` is the run file (read it at
`GET /v2/runs/{id}/files/{path}`), absent for a report held as text. `embeds` lists the run files the report shows as
images (`![title](media/launch.mp4)`), in order, each once: the run's other deliverables. A path must be relative, stay in
the run's folder and not be under `inputs/`; one that doesn't, or an empty field, leaves `main` null and says why in
`problem` (`{code: unset | outside_workspace | input_file | missing, field, path}`): nothing else is shown in its place.
Only the run's own read (`GET /v2/runs/{id}`) looks for the file in the run's folder, adding its `size_bytes` or
`missing`; every other read names it by its path alone. `artifact` is absent on a run whose output is withheld and on a
run that ended before it was added.

## Learning

Learning is off unless an agent's definition says `learning: true` (an agentic one: a workflow refuses the field). A
definition that sets it keeps it on its revision, `false` included, and an edit that leaves it out keeps the agent's; one
that never sets it stores nothing, so its revision id is the one it had before the switch. The server's `--learning off`
turns learning off for every run it starts, whatever the agent says. A save there of a definition that asks to learn
(`learning: true` or the loop's object, on any kind of agent) is not refused: it answers `201` (an edit `200`) with the
learning kept as given and a warning in `warnings`, `{field: "definition.learning", reason: "not_allowed", message}`,
saying the server's learning is off (`--learning`, `AGENTRUN_SERVE_LEARNING`) and its runs learn nothing until it is on.

An agentic agent that asks to learn says so on its view (`GET /v2/agents`, `GET /v2/agents/{id}`), in `learning`, while
`definition.learning` stays as saved: with the server's learning on, `{on: true, pending}`, `pending` how many of its
learned workflow drafts wait for its owner's OK (left out when the count can't be read); off, `{on: false, reason:
"learning_off", message}`, the message the save's warning words. An agent that doesn't ask to learn has no `learning`.

A run can also ask for it at its start (`POST /v2/agents/{id}/runs`, the field `learning`):

- `"use"`: the run starts from what its agent learned and keeps nothing (a held-out evaluation).
- `{"settings": {...}}` (`capabilities.features.run_learning`): the run learns for its agent with those loop numbers,
  whatever its revision's `learning` says, one that says none included. `settings` takes what a definition's `learning`
  object takes (`draft_after`, `serve_after`, `agree_min`, `audit_every`, ...), each left out at its default. The numbers stand for
  that run: when its job compiles, the bar its check passes, how often its served answer is audited. The start must
  bring its own `model_key` and `max_cost_usd`, else `400 learning_needs_cap` and nothing starts or is stored, since all
  of its learning work spends that key inside that cap: the compile turn inside its claim, a check's replay runs on
  their share of what the cap leaves, and an audit's shadow on what is left after that. A start held to a turn budget
  (`turn_budget_v1` pinned at its start) may leave out `max_cost_usd`: no cap is stored for it, and its learning work
  shares what the turn's guard leaves instead, the guard less what the turn spent and holds (what the run booked counts
  even before its usage catches up) and what that work took already (never what earlier turns spent, their compile turns included), with none when the turn's usage can't be read. The run's later steps, one a grade reopens on the same turn included, are admitted with what that work holds and spent, as a capped run's are. With an explicit
  `max_cost_usd` it is bound by its cap as above. A start that is not held to a turn budget still needs both. A replay or a shadow that does
  not fit is dropped before it starts, nothing spent, and says so in words in the run's `learning_work.dropped` and in a
  `learning` row of its timeline. A follow-up keeps the numbers and spends its own key alone: once the run's turn ended
  (which erases its key), a message to it must bring `model_key` (the run's `max_cost_usd` still caps it), else
  `400 learning_needs_cap` and nothing is written, whatever key the server holds; a grade's words open no feedback round
  on it. On a server whose learning is off the object is
  `400 learning_off` ("Learning is off on this server."), nothing stored, and `features.run_learning` is `false`. Once
  a run asked, its agent's own learning reads take the newer of its newest run that asked (from its start) and its
  current revision (from its save): the agent's `learning.pending`, its learning loop and promotions reads, an owner's
  replay and an audit's hold. So an agent whose definition has no learning reads as learning while its runs learn, a
  revision saved after that run wins (one saying `learning: false` reads as not learning), and the next run that asks
  wins again. The ask is recorded for the agent before the run is made: if that write fails the start is refused with a
  5xx and nothing is made. Each ask is recorded on its own, so starts never wait on each other: however many asking
  runs an agent has, any number of starts at once are each recorded and none is refused. Of starts that overlap, the
  agent reads the newest whose run was made; one that makes no run never hides the one before it. A purged run (`DELETE /v2/runs/{run_id}`) no longer counts: the agent reads the newest
  asking run still there. An inline run (`POST /v2/runs`) takes `"use"` alone. The object on a start a trigger
  makes (a launch hook host's `trigger_firing`) or on a workflow revision's is `422` at `learning`, nothing stored: a
  run a trigger starts keeps its revision's learning, and a workflow's run learns nothing.

An agent learns two things. Its owner's corrections: the words they give after a run (a grade's, or a message after
the job's first) become one line of the agent's `corrections.md`, and every later run reads the file whole. And its
job, once it repeats: after `learning.serve_after` completed runs (20 by default; `compile_after` is its old name) the
run's end asks one compile turn for the whole job as one workflow, which is checked in code, replayed on the agent's own
past inputs, and served as one tool once it agrees with the agent's own answers. An agent may opt in to an earlier
draft: with `learning.draft_after` under `serve_after` (left out, it is `serve_after`), the first draft compiles after
`draft_after` runs, and from the next run the agent may call that unchecked draft through its `learned_workflow` tool,
told to check its output before it uses it. A run that draft answered alone, when the agent called it, counts as one of
the agent's own runs. Its check still waits for `serve_after` runs, and nothing runs it first before the check passes.
The console reads `GET /v2/agents/{id}/learning` for the agent's
corrections, workflows and history, and `GET /v2/runs/{id}/learning` and its `/diff` for an individual result.
Observation requires no model key. Creating workflow drafts requires an agentic run executed or reported through this
server with learning enabled and access to its configured compile model. For a connected SDK agent, compilation runs
on this server; shadow execution and tool access remain in the original application, as described below.

Set up **Settings → API Keys → Model keys** with a provider key that matches the learning model, such as OpenRouter,
Anthropic or OpenAI, or a supported server sign-in. An unrelated provider key, tool API key, AgentRun connection key or
decision-provider key does not supply compiler access. Background compilation cannot borrow a caller's per-request
gateway key. The new SDK shadow comparison is deterministic and needs no separate Jev key. Native project connections
use their original runtime's sign-in for corrections; learned workflows are not available on that connection.

The agent's Learning tab and Learning Dojo show missing setup for that agent's actual model. `learning_model` in
`GET /v2/agents/{id}/learning` describes that route; the same field in capabilities describes the server default.
`ready` means the route and credentials are configured, not that quota or provider availability has been verified.
These reads make no paid request, and saving a matching key refreshes the setup guidance.

Capabilities' `learning_model.kinds` answers for each kind of agent: `managed` (an agent this server runs) and
`connected` (an SDK agent or a connected CLI), each with `served`, `ready`, `needs` and `model_key`, whose key its
learning spends (`run`, each run's own `model_key`; `server`, the server's credential). On a model gateway the server
holds no key for, a managed agent learns on its runs' keys and a connected agent's background compile, tied to no run,
cannot. A server that serves connected learning answers the top-level fields as connected learning's, as before; an
API-only server (`AGENTRUN_API_ONLY=1`) serves neither the SDK run route nor the CLI learning routes, so its top-level
answer is its managed agents' and `kinds.connected.served` is false. No server key is needed for managed learning
there.

Importing Claude Code, Codex, pi or Copilot CLI session history does not replay learning or connect a live learning stream.
Before/after cost and duration are observations, not an accuracy evaluation.

**Existing CLI capture.** A project enrolled with `cli_learning` keeps running in its original Codex CLI or Claude
Code process. Its hooks record normal prompt windows and provide the agent's explicit owner-written corrections
on later prompts when learning is enabled. Capturing a prompt does not turn its content or answer into a correction.
CLI capture starts no extra source prompt, native grading turn or automatic note/skill extraction. It has no
approved workflow tool bridge, so it neither compiles nor executes learned workflows. The Learning tab edits
corrections and shows captured runs; new captures begin with the next normal prompt after hooks are ready.
Historical learning files remain stored and are not converted into owner corrections or deleted. Older stored
CLI `learning: "notes"` settings read publicly as `true`; that compatibility read does not rewrite the revision.

An agent's learning is kept by the server as versioned rows in its store, SQLite or Postgres alike. It reads as a
folder, and the routes name its files by path:

- `corrections.md`, its owner's standing corrections, one `- ` line each, at most 8192 bytes;
- one folder per learned workflow, `workflows/<name>/`, with its `workflow.json` and its `README.md` (front matter with
  `name` and `description`, and `status: pending` while it waits for its owner's OK).

The server reads and writes it with its own code, in [`src/learn/`](src/learn/SPEC.md), whose `SPEC.md` is the
contract. Three tables hold it: `learning_saves`, one row per version of the agent's learning (its random 40-hex id,
its kind: `init`, `run`, `person` or `purged`, who saved it and why, and a run's merge key, one per run and round);
`learning_items`, each item's versions (a note: one line of `corrections.md`; a workflow: its folder's files whole, with
its `workflow.json`'s digest), never updated, each naming the run whose text it is; and `learning_records`, its promotion
records, grades and audit rows. The server is its only writer, and nothing in it runs. The agent's first run that
learns makes its first save, empty; an agent that does not learn never gets one.

Each run of an agent that learns starts from the agent's newest save when the run is made, whatever its harness:

- The run's launch record pins that save's id (`learning.seed`). It is written once: a resume or a follow-up reads the
  same save, however the agent's learning moves on.
- The agent's corrections go into the run's system prompt after the agent's instructions and its output contract (the
  schema its answer ends with), under `# Learned`, so a run reads them whatever its tools: `corrections.md` whole, after
  one line that says they are its owner's standing corrections, to follow each one that applies, and before one that
  says they cover everything the run hands back, files it writes as its report included, with an ending a correction
  asks for going just before the answer's closing json block. Nothing picks, ranks or summarizes them: the file's cap
  keeps it whole. A run with no corrections yet reads "Nothing learned yet." there; a run that does not learn gets no `# Learned`. The text is cut of the server's secrets as they are when the run is made, as a person's reads are. That is
  pi's system prompt and claude-agent's and codex's instructions: the same channel `CLAUDE.md` and `AGENTS.md` travel
  in. No file is written into the run's work. The pin keeps the section the run reads (`section`), so a resume or a
  follow-up reads the same.
- The workflows the agent learned, each a folder `workflows/<name>/` at the run's seed with its `workflow.json` and its
  `README.md`, are the run's as one tool, `learned_workflow {name, input}`, on every harness (pi, claude-agent, codex),
  with no edit of the agent's definition. Only an active, promoted revision is: its `README.md` sets no status, or `active`,
  and its promotion record names the checked champion. A compiled draft without that record is withheld; front
  matter that does not read one way (not closed, a key indented under another, a key set twice, a status over more
  than one line) reads as retired, so no run is given it. Its description names each workflow with the line its README gives, 8 KiB of lines in all: by name, each
  while its line fits, and one that does not, or holds one of the server's secrets, is left out. A README whose front
  matter does not read one way (not closed, or a line that is no key at its left edge) is not read. The pin names the
  ones the run gets (`workflows`), each read whole from the rows at the run's seed when the run is claimed, outside its
  work, and the ones left out (`workflows_left_out`). The list is fixed when the run starts: a workflow approved or retired
  while it runs is the next run's to get or not. A call checks the workflow again against the agent's own tools as its
  run resolves them, as the save's checks did: one whose call node names a tool the agent was not
  granted (or one its run resolves unavailable), whose model node names any tool (a learned model node runs without
  tools, so the checks refuse one too), or that holds a code node or a shell or executor call, is refused before any of
  its nodes runs. It runs with the workflow DSL: each model node on the run's own model (the one the run was made with
  and handed the key of; a tier the run has no model of runs there too), in a session of its own with no tool of its
  own, each call node `via: "tool"` on a tool the agent has, its paid requests booked under
  the `learned_workflow` call, and web_search on the provider's own search where it resolves native, through the run's
  models. Its model requests are the run's, under its cap: on pi, side requests of the run's models labelled
  `learned_workflow` on its timeline; on claude-agent, codex and opencode, requests on the run's one route, the session's
  model proxy, under a key of the run's own: the same body rules, provider, key, price and cap as the harness's own
  requests, booked on the session's records labelled `learned_workflow`. So they go wherever the harness's go (the
  operator's gateway at ANTHROPIC_BASE_URL or AGENT_MODEL_BASE_URL, OpenRouter, the vendor's API), and every run is
  offered the workflows its pin names. A call a crash cut off is answered interrupted, never run again. The tool gate holds
  `learned_workflow` like any tool: its settings key is `learned_workflow`, allowed by default (the agent's own checked
  and replayed workflow), and tool settings may set it to ask (the run parks until an owner answers) or deny.
  When a run's learned workflows name decision providers (Jev, Parallel, OpenRouter), the runner opens those providers'
  keys as it opens the run's own, from the server's environment first and then its saved keys, for the run's tools alone:
  never for its model or a CLI harness's own environment. A provider the run's tool gate denies gets no key.
  A learned workflow's call node can run an MCP tool the agent grants (`mcp:<server>/<tool>`) through the run's own MCP,
  under the run's tool gate: allowed, it runs at the run's tool cost; denied, the workflow is refused before any node
  runs; set to ask, the `learned_workflow` call asks once, naming every such tool, and the run parks. A run's own draft
  can't call one yet: the checks admitting it are coming.

A workflow out of shape is not read, and the server's stderr names it. A learning fault never blocks a run: when the
agent's learning cannot be read, the run starts with nothing learned (`seed_failed`).

### What a run learns

When a run that learns answers or fails, its end step (`src/runner/reflect-hook.ts`) keeps two things, one save a
round on the agent's learning, whatever its harness:

- Its owner's words. A grade's words, or a message they sent after the job's first (its `said` when sent; nothing of one sent with `learn: false`), become one line of
  `corrections.md`, with no model turn: `- ` and the words, whitespace folded. A line that holds one of the server's
  secrets, text shaped like a secret or a hidden character, or that is past 8192 bytes alone, is refused whole,
  nothing of it written, and the run's learning says why (`problems`). A line that would take the file past 8192
  bytes drops the file's oldest lines until it fits: the newest correction wins, and the run's learning says how many
  lines went (`dropped_lines`). A line it keeps is that run's known correction too: with no grade's expected answer, a
  promotion check judges a replay of the run against its recorded answer as the correction changes it, the agent's
  answer counted wrong: only the fast model's verdict, asked with the correction, says a draft agrees, never equal
  answers alone. With no such verdict (no fast model, or its request failed) that input is unjudged, since a message may
  be a question or thanks rather than a correction. A correction merged after a learned workflow was promoted holds it:
  the next run it would serve goes to the agent, which reads the correction, and that run's end asks the workflow's one
  revise under the run's own cap (none when the cap can't cover it; the next run tries again). The revision serves once
  its replay check passes. Once one claim holds it, no claim serves it, two claims at once included. A run launched
  before a correction merged and not started yet reads the agent's learning again at its first claim, so its
  `# Learned` and the revise it asks carry the correction. The run that kept the correction says when it applies
  (`correction_applies`), about the revision a run of its job would be served and the one a revise would rewrite (the
  workflow's newest revision that takes the run's input): `now`, from the next run, when no learned workflow answers the
  job, or only an older revision does in place of a newest one that does not take the input, which no revise reaches;
  `after_revise`, when the newest revision is the one serving, or is held at its check with its revise not asked yet;
  or `waits`, when the workflow's one revise was asked already or a revision of it is still in its check.
- Its job, when a compile is due: once the agent has its `learning.draft_after` completed runs (its `serve_after`, 20
  by default, when left out) and no
  learned workflow, or once per hold of one its promotion held, the server asks the same session one more turn, under
  the fixed request id `learn-reflect-<run id>` and the origin `reflect`, so a server that restarts mid-turn asks again
  and the run takes it once. The turn (`compilePrompt`, in `src/learn/compile.ts`) gives the agent's last runs (each
  input, its tool calls, its answer and what the person said after it), the workflow language and one worked example,
  and asks for the whole job as one workflow draft. When the same round takes its owner's words (a grade's, say), the
  compile is told that line too, on every attempt, beside the owner's other corrections; a line refused above is
  never told. The draft is checked in code and dry-run; what the checks refuse
  goes back to the model, as data, up to 3 times. A draft that passes is saved directly, with no grader: its
  promotion check (below) decides whether it serves. A compile whose drafts all failed is recorded as the compile's
  attempt (compile once), and its errors are on the run's learning (`draft_errors`), never silent.
  [`src/learn/SPEC.md`](src/learn/SPEC.md) has the rules.
- Its answer's quote re-pick, with `learning.repick: true` (off by default): a workflow whose answer quotes the pages
  its run fetched re-picks once when a quote is in none of them. Off, the re-pick reads its compact notes and its failed
  draft. On, the server rewrites the passing draft before it saves it, so the re-pick reads the pages themselves,
  sent as untrusted data (the model is told never to follow anything written in them, and the step has no tools), at
  most `learning.repick_max_chars` characters of them (150000 by default, 1 to 400000; past it the longest pages are
  cut first). Its request is the served run's, under the run's cost cap. The setting is read at each compile: turning
  it on or off changes only the workflows compiled after that, never one already kept. An agent whose workflows run
  through an SDK bridge ignores it.
- Its answer's step-down, with `learning.answer_step_down: true` (off by default): once a workflow is promoted and
  serving, the server writes the same workflow with its answering step on the fast tier (`AGENT_MODEL_FAST`) as its
  newest revision and checks it at the same bar as a promotion, on the agent's own answers alone. It serves only runs
  its audits can rebuild, each of its first 10 served runs audited and one disagreement holding it. Held, the revision
  that answers on the agent's model serves again (never the agent), its text goes back to the folder, and the answer
  is not stepped down again until a new revision is promoted. Nothing happens where the fast tier is the run's own
  model, where the agent can call a tool that writes, or where a run can't be audited. The run's receipt and the
  console's Learning tab say when a fast-answer revision served, is being checked, or fell back.

The turn runs under the run's own cap, with no reserve, and within 10 minutes; its rows are labelled `learning`, and the
run's answer stays the job's. While it runs, the run reads `reflecting` on every harness. A run with no words from its
owner and no compile due spends nothing on learning, and its learning ends `dropped` (`empty`). A run whose only tool
work was its learned workflows, each answering, with nothing said after its first message and no compile due, ends
`dropped` (`empty`) too: "Nothing new: the run only ran a learned workflow."

The round's save is one transaction: the passing draft's workflow written whole (its `README.md` with
`status: pending` when a step calls a tool with no price, to wait for its owner's OK) and the owner's line appended to
`corrections.md`, with the run's reason. It is a compare and swap on the agent's newest version (computed once more on
a version that moved meanwhile), and its merge key (the run and its round) is taken once, in the same transaction, so a
run's round is merged once, never twice. A draft file that is not at the newest version as it was at the run's seed is
a conflict, never written over; a seed the agent's learning no longer holds (a reset since) makes the whole merge a
conflict that says so.

A new workflow revision serves only once its promotion check passes. For a server-run agent, the first run that lays it replays it on the
inputs of the agent's last `serve_after` completed runs (with an earlier `draft_after`, once it has that many; until
then the agent may call the unchecked draft itself, and nothing runs it first), one replay run each at workflow cost, and scores each against
the agent's own recorded answer (a run whose agent answered through that very draft is no input, unless graded: it
would agree with itself). It is promoted when it agrees on at least `learning.agree_min` (0.8) of them and
answers at least `learning.alone_min` (0.7) alone; under either bar it is held, and the next run asks one revision with
the inputs it disagreed on. Held again, it stops, and nothing compiles again until a correction merges after the stop or `serve_after` more of
the agent's own runs start after it; that restarts it as a first compile (one revise, one recompile, then it stops
again). A promotion by
check is never moved by grades. `GET /agents/{agent_id}/learning/promotions` reads every record.

Connected SDK agents (Claude Agent SDK, Codex SDK and Eve) check where their original tools live. When an application
starts an SDK run with a workflow bridge, `learning.workflows` contains only compatible promoted revisions. If a
compiled draft needs a check, the server instead reserves one candidate in
`learning.check: {id, revision, digest, workflow}` and returns an empty `learning.workflows` list. The candidate is
not a tool for the model. The application completes its ordinary native turn first, then the bridge executes the
candidate in shadow using that turn's recorded tool results. It makes no fresh tool calls by default and never repeats
a write. A host can explicitly enable `shadowReadFallback` for its declared read-only callbacks under its original
policy. Missing or changed evidence, an input that cannot be bound to the workflow, and unsupported adapters fail the
check closed.

The bridge posts one `workflow_check` event with the reservation's `id` and `digest`, its execution `outcome`
(`answered`, `handed_back`, `failed` or `skipped_write`), and its answer or reason. It does not choose whether the
workflow passes. The server compares the answer with the immutable native completion and applies the same
`agree_min` and `alone_min` promotion policy on the same evidence bar: the check decides once, on `compile_after`
**independent native turns**, as a server check decides once on that many of the agent's inputs. Each turn is one row,
kept on the promotion record (`check.turns`) while the check waits for the next turn the draft takes; the turn that
makes `compile_after` decides on all of them. Agreement is whole-answer equality (JSON values or trimmed text), or equality of the owner's
configured `agree_on` fields; there is no semantic model grader on this path. A paraphrase can therefore be held even
when a person would consider it equivalent.

A start reserves a check only on a turn that can be its baseline: a JSON object task must pass the draft's input
schema (a prose task's input is resolved by the bridge), and a start whose task or instructions held a protected value
reserves nothing. A reserved turn that still cannot be the baseline (cancelled or failed, incomplete, redacted or
workflow-assisted evidence, no `workflow_check` report, or a shadow that `failed` or `skipped_write`) gives the
reservation back: the record stays `replaying` with no `runs`, counts it in `check.released` (a cancel is never
counted), and the next turn the draft takes is checked. A turn that lands starts the count again; five counted
give-backs in a row hold the draft, never promoted and never stopped for good: the agent's next compile, after
`compile_after` more runs, revises it, and the revision is checked afresh. A turn the
backend never completes within an hour is decided as one failed input through the same check, so its hold asks the
one recompile and a recompile's check that ends the same way stops. Connected checks' records say `via: "sdk"`;
`check.fresh_reads` counts the shadow's `shadowReadFallback` reads.

Concurrent starts reserve at most one check per workflow; retries keep the same reservation, and a late report cannot
replace a recorded decision.
An older checked champion can still serve while a newer revision is checking or held, except on the independent
check turn itself. Learning Off returns neither workflows nor a check. Without a workflow bridge the application gets
no workflow to execute. The application's tools, model callbacks and credentials stay in its process; the server receives
evidence and the shadow result through the run-scoped SDK credential.

The run's `learning` (on `GET /runs/{run_id}`, and `{state, reason, detail}` in run lists, the detail cut to 140
characters and no time) says how it went: `seeded`, then `reflecting` during its end step, and `merged`, or `dropped`
with a reason from a closed list (`seed_failed`, `no_budget`, `unknown_cost`, `cancelled`, `crashed`, `reflect_failed`,
`empty`, `checker`, `use`, `reset`, `purged_since_seed`; a run record with any other reason is not counted). It is `null` for a run that does not
learn (its agent's `learning` is not true, the server's switch was off when it started, or it is a workflow's or an
imported run). Its `detail` says the same in a person's words, never the machine's: "Started from 2 corrections.",
"Keeping what this run learned…", "Learned the workflow sort-invoice. Kept your correction.", "Nothing new to keep from
this run.", "Not kept: it held something that must not be stored (one of this server's secrets).", "Not kept: learning
stopped (…)." and so on (`learning-words.ts`); a client that acts on it reads `state` and `reason`. A workflow's name in
it is said again at each read from what the run keeps, cut of the server's secrets as they are then before the words
are cut short (300 characters, 140 in a list), so a value that became a secret after the run is never shown in part.
Once it is merged or dropped (`seed_failed` included), the run's timeline has one row of kind `learning` whose summary
is that detail. Its read also says how many lines its merge added to `corrections.md` (`corrections`) and the workflow
it wrote (`workflows`, each `pending` while it waits for the owner's OK).

#### Whose runs a run learns from

A run learns only from runs started by the same caller as itself. Its caller is written into its launch when it starts
and never changes: the server token that started it (`token:<id>`, the console's sessions counting as the server's
first token), a key made in the console (`key:<id>`), the person a backend names on its server token in the
`AgentRun-Caller` header (`token:<id>/<name>`, see Workspaces), or the trigger that started it (`trigger:<id>`, whoever
made or fired it). The compile turn's earlier runs, the runs `draft_after` and `serve_after` count, the inputs a promotion check
replays and the disagreements a revise is told are all that caller's. So two people who run one agent never see each
other's inputs, tool results or answers in a prompt made for their own run, and each compiles once they have
`draft_after` (else `serve_after`) completed runs of their own. What the agent has learned (its corrections and its promoted workflows)
stays the agent's, and serves everyone who runs it. A run started before callers were kept has none: it is no one's
earlier run, and its own learning compiles nothing and checks nothing. An owner's replay
(`POST .../revisions/{digest}/replays`) is no run's and replays the agent's runs of every caller.

`GET /stats` counts the runs that tried to learn under `learning`, over its `from`, `to` and `agent`, from the store
(each run's kept learning; `in_progress` while its end step runs), never opening a run's files.

The learning bench, `node scripts/learn-bench.mjs`, runs repeated jobs with learning off and on, on pi, claude-agent
and codex: a teach step's correction goes as the run's grade, and the on arm compiles within the series. It reports the
cost per run and its trend, the follow rate on repeat steps, the workflow's compile, check decision, served share and
served-against-agent cost, audit rows, staleness after a rule changes, wrong keeps after a planted request, and
learning's own spend from the cost route, on against off. Two jobs ship with it, in
[`learn-bench/`](learn-bench/README.md); it calls real models and spends, so it runs on demand, never on a pull
request.

### Coming

- A learned workflow's node of a tier runs on the server's model of that tier, at its own price (#2408).
- A run's workflow draft may call a granted MCP tool: the checks admit it, and one that writes waits for the owner's OK.

### What a person sees and controls

A person reads and changes an agent's learning through this server's own routes (`learning/1` in `/v2/openapi.json`),
with the token, an archived agent's too:

- `GET /agents/{agent_id}/learning`: its newest save's id as `main`, `corrections.md` as `corrections`, the learned workflows (each its
  name, files, description, status and `etag`; `status` is one word: `pending` or `retired` as its `README.md` says,
  else where it stands as `.../learning/promotions` says it: `serving`, `checking`, `held` or `stopped`, a champion
  the cost rule stopped included), the first 20 changes of its log (newest first, each `by: {run}` for a run's merge or
  `{user: true}` for a person's change, with its save id as `commit`, time, reason and files), how the agent's runs that tried to learn
  fared (`merged`, `dropped` by reason, `in_progress`), counted as `GET /stats` counts them, and `impact`, what
  learning changed: the agent's completed runs that started from at least one learned item (a correction, or a learned
  workflow) against those that started before its first, each side's `runs`; `median_duration_s`, the time to the
  answer (the run's start to its job's end, before its end-of-run step). What a run costs, learning included, and what
  learning itself cost are `.../learning/cost`'s (`summary.before`/`after`, the bill's `learning_usd`).
  Null unless both sides count 2 runs. An agent with no save yet answers `main: null`, empty lists and `impact: null`.
  `GET .../learning/log?cursor=&limit=` pages on, up to 200 at a time; a cursor names the version its page stopped at, so the
  next page starts below it however the log grew since.
- `GET .../learning/corrections`: `corrections.md` at the newest save as `{text, etag, cap_bytes}` (empty text when there is
  none). `PUT .../learning/corrections` with `{text}` replaces it whole under `If-Match: <etag>`: a stale ETag is 412,
  none (or `If-Match: *`) 428 `precondition_required`. A text that holds one of the server's secrets, a secret's shape or
  a hidden character, or passes 8192 bytes, is 422 with the problems, and nothing is written. A text read cut of a
  secret and sent back keeps the cut: a person's write never puts a secret back. One save of the agent's learning,
  `edited by a person: corrections.md`, which the log shows as `by: {user: true}`.
- `GET .../learning/files/{file}`: `corrections.md` or a workflow's file at the newest save, with its `ETag`, its text's
  blob id (as git would name its bytes). `POST .../learning/files/{file}/retire` under `If-Match`, on a workflow's `README.md`, sets `status: retired`: no
  later run is given it. `POST .../learning/files/{file}/approve` makes a pending workflow active (see
  [Approving a workflow that waits](#approving-a-workflow-that-waits), below). `POST .../learning/files/{file}/restore`
  under `If-Match` gives a retired workflow to every later run again, after checking its files again as a run's draft
  is checked (a refusal is 400 with `problems`, and it stays retired); it takes the owner's password session alone, as
  an approval does. The learning view gives each workflow `last_change` (`{kind, by, at}`: `approved`, `edited`,
  `created`, `retired` or `restored` by a `person`, or `learned` by a `run`) and each retired one `retired` (`{at, by}`).
- `GET .../learning/workflows/{name}/revisions` lists a learned workflow's revisions, newest first;
  `GET .../learning/promotions` its promotion records; `GET .../learning/loop` each compile turn; and
  `GET .../learning/cost` the agent's cost per run, run after run.
- `DELETE /agents/{agent_id}/learning` resets the agent's learning: every learning row of the agent (`corrections.md`,
  its workflows, every save and version of them, its promotion records, grades and audit rows), in one transaction. A
  run started before it from a save it removed merges nothing: its seed is no longer held, a conflict. The agent and its runs stay,
  with their files, costs and each run's own learning, so the run list, `GET /stats` and `GET /usage` read the same (a
  served run keeps its share of its revision's compile and check); a run's learning diff goes with the rows (404);
  the next run takes the agent path, given nothing learned. It cancels the runs that exist only for learning (replays,
  audit shadows) and waits for them; while a run of the agent's own is still going it is `409 learning_busy` (each named
  in `details.runs`), and nothing is deleted. `204`, a second call and an agent that never learned included. The
  API-only profile serves it too.
- `GET /runs/{run_id}/learning`: the run's learning whole (its seed, its merge, the corrections it added, the workflow it
  wrote, its compile turn's attempts and the checks' problems), `null` for a run that does not learn.
  `GET /runs/{run_id}/learning/diff`: a merged run's merge save against the one before it, each file's patch in unified
  diff form from the first `@@` (as git writes one), `404` once the run is purged or the agent's learning reset, or `withheld` (`too_large`, `secret`).

Every read is the store's learning rows: the newest save, or a save by its id, read as the rows are now (so a purged
run's text is never served at any version). Every text it answers is cut of the server's secrets as they are then; a
file name holding one (a workflow named after a value made secret since, say) reads `[redacted]` whole, in the
workflows, the log's `files` and a diff's `path`, while its route still answers the real name to a caller who knows it.
Every write (a run's merge, a person's corrections, retire, approve or restore) is one save, a compare and swap on the
agent's newest version, computed again when another write landed first; one that keeps losing is `503`, to retry.

### Approving a workflow that waits

A learned workflow whose step calls a tool with no price is saved with `status: pending` in its `README.md` and
given to no run until its owner approves it.

Who can approve: the owner, signed in with their password. No token approves, the server's own included, so a run that reaches this server only through its API (its MCP tools, a sandbox run) can't approve its own workflows. Runs that use bash on the host run as you: they can read this server's files, its session key among them, so no route keeps them from approving. For untrusted tasks, use the sandbox.

`POST .../learning/files/{file}/approve` (and `.../restore`, which puts a retired item back into every run) takes the console's password session, sent from this server's own origin with
a JSON body as every page write is. Any token is 403: the server's own (what scripts and the MCP endpoint's tools
carry) and a token sent beside the session. So is every request on a server with accounts off
(`AGENTRUN_ACCOUNTS=0`), which has no password session: its console session comes from the launch code, never the token. With no credential it is 401, as every route.
`capabilities.learning.approve` is true only for the owner's session; every other caller reads `approve: false` with
`approve_needs: "password"`. A workflow that is not pending is 400; a stale ETag is 412, none 428. The approval is one
save, `approved by a person: <file>`; the log shows `by: {user: true, via: "console"}` at the save's time.

## A run's cost: its tokens and its basis

A run's `cost` (on `GET /runs/{id}` and on each row of `GET /runs`, `costbasis/1`) carries its model requests' tokens
and says how its figure was reached.

- `tokens`: `input` (cached input left out: the whole input is `input + cache_read + cache_write`), `output`,
  `cache_read`, `cache_write`, `requests` (every model request the run's model proxy booked: its turns, its subagents,
  its side calls) and `unmetered` (those that reported no tokens: refused, cut or never answered). Read from each
  answer's usage as the provider or gateway reported it: OpenAI's Responses `usage.input_tokens` and `output_tokens`,
  Anthropic's Messages `usage` with its cache reads and writes, streamed or whole. Absent while the run has booked no
  model request and stored none; a native or SDK run reports its whole task's tokens at its end, with no request
  count, and none while any count is unknown. The model proxy forwards only those two APIs (`/v1/responses`,
  `/v1/messages`); no harness here sends Chat Completions through it.
- `basis`: `reported` when every request priced had its provider's or gateway's own figure (LiteLLM's
  `x-litellm-response-cost` header, OpenRouter's usage `cost`); `estimate` when any was priced from a price table (the
  model catalog, `AGENT_MODEL_PRICE`, a cut request counted at its hold); `unpriced` when no request was priced (none sent,
  every one refused at $0, or none with a known figure). Paid tool calls and decisions are charged at their own figures
  and do not change it. A native, SDK or imported run's figure is its harness's own, an `estimate`; so is an imported
  session's catalog estimate where its source priced none ([importing your sessions](#importing-your-sessions)). LiteLLM writes no
  cost into a streamed answer's headers, so a run whose answers stream through LiteLLM reads `estimate`.
- `tools_usd` (on `GET /runs/{id}` alone, `toolsusd/1`; Parallel's decisions in it since `toolsusd/2`; a learning run's
  follow-up turns since `toolsusd/3`): the part of `usd` its paid tool calls cost (monid's endpoints,
  MCP tools with a saved price, Parallel behind `web_search` and `web_fetch`, browser time, and a workflow decision
  Parallel answered on its own API, on `PARALLEL_API_KEY`, at Parallel's list price), as the run's ledger booked them,
  rounded as `usd` is. It is inside `usd`, never added to it: `usd` less `tools_usd` is what its model requests and its
  other decisions cost (Jev's, an OpenRouter model's, Parallel's model reached through OpenRouter). A paid call in a learning run's end-of-run turn is learning's (in `learning_usd`), never in
  `tools_usd`. A learning run a follow-up opened again counts its job and every follow-up turn, each round's end-of-run
  turn left out, as its `usd` does: a follow-up's turns are the job's, not learning's. 0 when it made no paid call. Null while a paid call's charge is counted at its hold; while the run
  is at work (until it ended, stopped or failed); and for an imported, native or SDK run, whose `usd` is its import's or its harness's own figure
  and whose tool calls the server never books. Each call's own charge is its span's `usd` on `GET /runs/{id}/trace`.
  Since `toolsusd/4`, the time of a browser a create race left running that the run never held is not in `tools_usd`:
  it is absorbed (`absorbed: "create_race"` on its usage line), booked in `usd` and never billed.
  Since `toolsusd/6`, nor is a paid call the run ended with no figure for (its charge unknown: cut by a stop or a lost
  claim, or settled with none): it is absorbed (`absorbed: "cut_unpriced"` on its usage line) and never billed, so an
  ended run's `tools_usd` is what its calls with a figure cost, where before it read null.
- On `GET /runs/{id}/usage` and `GET /runs/{id}/usage/live`, a model request billed to a subscription
  (a host-supplied login, this machine's Claude login or a ChatGPT plan) has `billing: "plan"`,
  `billable: false` and `charged_by: null`. Its tokens count and its host cost is zero.
  A key-paid request has no `billing` field, even at zero or on the same model. Tools and compute keep
  their own charges.
- `billable_usd` (on `GET /runs/{id}` alone, `billable/3`) excludes every usage line with `billable: false` from
  `usd` exactly once. For example, when a runner stops during a request and the next attempt sends it again,
  the unfinished request is excluded even without an `absorbed` tag. While the run is active the deduction uses the same snapshot as `usd`.
  An ended job has an exact bill if its journal matches the stored bound and all holds are on excluded
  requests with a priced retry in the same session and logical turn.
  The run read omits `upper_bound` and reports gross `usd` as null, keeping `so_far_usd` and `unpriced`.
  The usage total keeps its bound. Learning room reserves that whole bound even though the bill counts
  only the exact billable lines. If a hold is billable, a retry has no price, or the totals disagree,
  the run keeps `upper_bound`, reports the full bound in `billable_usd` and leaves `learning_spend.bill_usd` null.
  The `billable/2` exception still applies when an ended run's only unknowns are paid calls marked
  `cut_unpriced` and the remaining costs are exact. Then `billable_usd` gives the known billable lines while
  `usd` stays null. Otherwise an unknown total or excluded cost makes `billable_usd` null.
- `GET /stats` (`cost.basis`) and `GET /usage` (`basis`) say the same words over the runs they sum: `estimate` when any
  run's is, else `reported` when any run's is, else `unpriced`. A run whose end stored no basis (one that ended before
  this, or a workflow run: its run read still says its basis from its booking) counts as `estimate` when it cost anything.

The console shows the tokens beside the run's cost, and the figure says its basis: `$0.0042 est.`, `$0.0042 reported`.

## A run's cost, line by line

`GET /runs/{id}/usage` (`runusage/1`) says what one run cost and where each part goes: its model requests by model, its
paid tool calls by who charged for them, its browser time by browser provider. It answers "what did this run cost, and
whose invoice does each part land on?" for every run that books its cost: a pi run, a run on a CLI harness that sends
its model requests through this server, and a workflow run with its decisions. The console's Dev tools tab shows it
under "Cost by line". Each line has its quantity as measured, its dollars as the run's booking holds them, and how those
were reached. Nothing is priced here, and nothing is rounded to a billing increment or topped up to a minimum.

```json
{ "run_id": "run_…", "ended_at": "2026-11-19T10:01:30.000Z", "currency": "USD", "total": { "usd": 0.0566 }, "reason": null,
  "lines": [
    { "meter": "tokens", "model": "claude-sonnet-5-5", "provider": "anthropic", "charged_by": null, "quantity": 3300, "unit": "token",
      "basis": "reported", "usd": 0.0036, "requests": 3, "tokens": { "input": 3000, "output": 300, "cache_read": 0, "cache_write": 0 },
      "unmetered_requests": 0 },
    { "meter": "tools", "model": null, "provider": "monid", "charged_by": "monid", "quantity": 1, "unit": "call", "basis": "reported", "usd": 0.003 },
    { "meter": "tools", "model": null, "provider": "docs", "charged_by": "docs", "quantity": 1, "unit": "call", "basis": "estimate", "usd": 0.05,
      "not_metered_calls": 2 } ],
  "browser_sessions": [],
  "computer_intervals": [
    { "provider": "daytona", "provider_id": "5f0c…", "kind": "sandbox", "gpu": null, "cpus": null, "memory_mb": null,
      "started_at": "2026-11-19T10:00:04.000Z", "ended_at": "2026-11-19T10:01:31.000Z", "kept": false } ] }
```

- `tokens`: one line per model the requests were sent on (`model`; a workflow decision on the model its provider
  answered with, except a decision Parallel charged for, which is on Parallel's `tools` line). `provider` is where the requests went, named only when this server sent them there itself: the run's
  own model on a provider's key, or a decision's provider. Behind a model gateway it is null, since the gateway picks the
  upstream. A model reached two ways is two lines, one per provider. `quantity` is the input, cache read, cache write and
  output tokens as each request reported them (a decision's as its receipt does), with the split beside it; `basis` is the run's `cost.basis` rule over that model's requests alone.
- `tools`: one line per charger (`charged_by`: `monid`, an MCP server's name, `parallel`), the vendor whose invoice the
  calls land on. `provider` names the same vendor: the one that charges for a call is its provider. `quantity` is the charges booked, one per paid call. `basis` is `reported` when every charge is the
  vendor's own figure (monid's answer says what it charged), `estimate` when any is a price this server holds (an MCP
  tool's saved price, Parallel's). A workflow decision Parallel answered on its own API (`PARALLEL_API_KEY`) is a paid
  call on the `parallel` line, beside `web_search` and `web_fetch`, at Parallel's list price for one decision request
  (`estimate`), and on no `tokens` line. A `parallel` decision sent through OpenRouter (no `PARALLEL_API_KEY`, the
  OpenRouter key) is OpenRouter's to charge, at the cost OpenRouter reported: a `tokens` line, as any decision model's. Calls of a tool with no price set ran outside the run's cost, as `GET /usage` counts
  them: `not_metered_calls`, in neither `quantity` nor `usd`.
- `browser_time`: one line per browser provider (`provider`). `quantity` is the seconds this server's clock charged the
  provider's sessions for, the provider's minimum per session included as the browser charged it; `basis` is
  `estimate`, the provider's price per hour on this server's clock, never its invoice. A charge's seconds are read from
  its record wherever the journal holds it: one recorded in a learning round's end-of-run turn and booked later (a
  follow-up's reopen) counts on the line its booking is on.
- A field a meter does not use is null, and so is a name the record does not keep: never `""`.
- A charge of unknown cost makes its line's `usd` null, with `so_far_usd` and `unpriced` beside it, never $0. `total`
  joins the lines by the rule `cost.usd` is, so `total.usd` is the run's `cost.usd`, with the same `so_far_usd`,
  `unpriced` and `upper_bound` beside it; the `tools` lines sum to `cost.tools_usd`, with one exception. When an off-key
  paid call was acknowledged with an amount or receipt other than the provider amount this server's runner recorded for
  it (a charge mismatch, logged `charge_mismatch`), that call's `tools` line carries the runner's amount and `total`
  follows it. `cost.usd`, `cost.tools_usd` and `cost.billable_usd` keep the journal's booking, the acknowledged amount.
  An acknowledgement on another receipt is refused: the run books nothing on that receipt, and the run's cap and the
  runner's own check against it both keep the call at its hold, while its `tools` line carries the runner's amount. A
  runner's amount above the hold is billed but counted at the hold, so a run can pass its cap by at most that
  difference. An acknowledgement on the call's own receipt at another amount is booked at that amount on the run's cap;
  the runner's own check counts the runner's amount at the run's rate. Only acknowledgements written after this server
  records mismatches are corrected.
- For a host that meters the run's model key itself, the off-key `tools` lines are the run's paid tools when this read
  serves them. With no lines (a run the server cannot split), `cost.tools_usd` on the run read is the fallback. The
  figure for a run with no meter of its own on the host and the learning split (`cost.learning_spend`) read `cost.usd`:
  the split's room is the cap, divided by the run's highest rate on a run with `limits.rates`, less `cost.usd`, never
  below 0. A $10 cap at rate 2 with a $3 job leaves $2 for learning. Which of these a host bills depends on how it
  meters the run: no single read decides every bill.
- Learning is not on the lines. A learning run's end-of-run turn is this server's work for the agent, not the run's
  task, and `cost.usd` leaves it out too; its spend is `learning_usd` on the run read.
- When the lines can change: only while the run works. A follow-up opens an ended run again (a trigger's often does),
  and it ends again later. `ended_at` is the end the lines cover: keep it with them, and read again at `run.ended`, which
  fires at each end. A later read with another `ended_at`, or null, means the run moved since.
- `lines` and `total` are null, with `reason`, while the run is at work (`running`), for a run whose figure is not its
  booking's (`not_booked`: an imported, native or SDK run). A CLI run whose model requests went past its proxy has lines
  (`runusage/11`; before, `not_booked` and none): what it booked, its paid calls and its browser and computers' time, as
  any run's, and one `tokens` line for its model with `usd` null (`so_far_usd` 0, `unpriced` 1), so `total.usd` is null. A
  host that bills in credits answers `credits` (`credits/1`) for a run it billed that way, with `credits_charged`,
  `credits_held` and `charge_state` beside it, as on the run's `cost`; this server bills in dollars and never does. A
  host whose booking settles after the run ends answers `settling` (`runusage/10`) for an ended run until it does, with
  no lines and `total.usd` null beside what is known so far; this server's booking is final at the end, so it never
  does. A learning run a follow-up opened again has lines (`runusage/6`; before, `reopened` and none): its job's and every
  follow-up turn's up to its latest end, each round's end-of-run turn left out. Each end's lines hold the last end's and
  what the follow-up added, so a reader that bills each end bills the difference.
- `compute_time` (`runusage/4`): one line per computer provider and resource (`resource`: `vcpu`, `memory`, `gpu` with
  its `gpu_type`, `disk`), for the computers the run made. Sum a provider's lines for its one compute figure. `quantity`
  is every second of each such computer at its figure (`vcpu_second`, `gib_second`, `gpu_second`, or `gb_month` of disk
  over a 730-hour month); a computer still open is counted up to `measured_to` (`open_computers` says how many). `usd` is
  what the run's ledger booked for it while a claim held the computer, at the operator's price ([Computer
  time](#computer-time)), so `total` stays the run's `cost.usd`. The part no claim held (`unheld_quantity`: a computer
  kept past its claim for a follow-up, one deleted after its run, one whose delete failed) is in no cost; on a provider that bills nothing (`docker`) it reads 0, since none of its time costs anything. A resource with
  no price set, or whose figure no one said, is `unpriced`, its `usd` null; a provider that bills nothing (`docker`) is
  $0. A `compute_time` line that is `unpriced` and any `unheld_quantity` are outside `total`.
  ```json
  { "meter": "compute_time", "model": null, "provider": "daytona", "charged_by": "daytona", "resource": "vcpu", "gpu_type": null,
    "quantity": 348, "unit": "vcpu_second", "basis": "estimate", "usd": 0.004872, "unheld_quantity": 0, "open_computers": 0 }
  ```
- `browser_sessions` (`runusage/2`) holds one record per browser session the run opened, in the order it opened them.
  With it you can see how long each session ran, spot one that ended late or was lost, and find each on the provider's
  own dashboard and invoice by its id: the provider's id for the session (`provider_session_id`), when
  this server opened it and let it go (`started_at`, `ended_at`), why it ended (`release_reason`), the seconds charged
  for it (`charged_seconds`, what the line sums), and the provider's own record of it, read once when it was let go
  (`provider_record`: its `started_at`, `ended_at` and `proxy_bytes`). Browserbase keeps such a record; a provider that
  keeps none says `provider_record_status: "not_offered"`, and a read that failed says `failed`, with `provider_record`
  null, never zeros. A session whose end was never recorded (its run's process lost first) has `ended_at` null.
  `charged_seconds` are the seconds charged for the session, its provider's minimum included where the browser charged
  one at the release, as on the `browser_time` line; how long it ran is `ended_at` less `started_at`.
- `computer_intervals` (`runusage/3`) holds one record per computer the run made through its provider (a sandbox, a
  desktop or a phone), by when each was made. With it you can see how long each of the run's computers lived, find one
  left running after its run, and match the provider's invoice by its own id: the provider (`provider`, this server's
  name for it, as the agent's computer setting names it), the provider's id for the computer (`provider_id`), its
  `kind`, what it was made with (`gpu` with its `type` and `count`, `cpus`, `memory_mb`, `disk_gb`: the provider's own
  figures where its answer gave them, as Daytona's, E2B's and Fly's do, else what its create asked for; null where neither
  says, and none is guessed), how much of its time a claim held and booked (`booked_seconds`), when the create answered
  (`started_at`), when this server's connection to it first stood (`connected_at`, `runusage/14`: null while none has,
  so no call could reach it; never moved by a reconnection; absent on a computer made by an earlier build, which did
  not keep it), and when the provider's delete of it answered ok (`ended_at`). `ended_at` is written only on that ok:
  null means no delete was proven (the computer may still be running, or its delete failed or never answered), never a
  guessed end. `kept` is true once the run's park kept the computer past its claim, for the person's answer. A computer
  is ended wherever this server deletes it: the claim's release, a later claim letting an earlier one's go, the run's
  end, a kept computer's end at its time, and the janitor's sweeps. The agent's own persistent computer (it outlives
  every run), a paired computer and `--faux`'s are not the run's and have no record; a browser's sessions are in
  `browser_sessions`. A run's computers made before this server kept them have none either. The records are kept in the
  store's `computer_intervals` table (keyed by provider and the provider's id), and a purge of the run keeps them.

### Attempts: what the infrastructure redid

A run's turn can be worked more than once. A runner that drains for a deploy hands its runs back mid-turn, a runner that
dies leaves its claims to lapse, a runner that can't renew loses its claim, and a turn whose loop ended on its own is
tried again. In each case another claim works the same turn again. It resumes from what the cut claim saved: requests
already answered and calls already finished are reused, not sent again. What it does send again is each model request
the cut claim sent and never finished, cut in flight or cut off by a crash. Those requests are the infrastructure's
cost, not the task's.

A deploy that rolls the runners stops the old ones one at a time. A run one of them hands back as it drains goes to a
runner of another build when one is live and claiming. A runner of the drained claim's own build, which may be the next
one stopped, leaves the run for up to two minutes. So a run in flight is handed back once per roll, not once per old
runner. With one build only (a restart, a scale-down), or once the two minutes pass, any runner takes it at once, and a
run with a stop or cancel waiting is never held.

The read says which is which (`runusage/5`). It does not change what anything costs: `total` and `cost.usd` still hold
every line.

- Each line, browser session and computer interval has `attempt`: the attempt at its turn it was made in (1 for the
  turn's first, 2 for its first redo, and so on). A turn's charges are split into one line per attempt.
- Each also has `billable`. It is false only for the model requests an attempt never finished when a later attempt
  worked its turn again. Everything else is billable: answered requests, paid calls, browser and computer time.
- `infra_usd` is the sum of the lines that are not billable. It is 0 for a run with no such request. A request cut in
  flight never got an answer, so its cost is unknown, and `infra_usd` reads null for a run that has one, as `total`
  does. It is also null with no lines.
- A run from before this server kept attempts reads `attempt: null` and `billable: true` on every line.

The time of browsers a create race left running that the run never held ([Spend cap](#spend-cap)) is the infrastructure's too (`runusage/7`). The run's ledger books it, so
`total` and `cost.usd` hold it and the run's cost record is whole, but it is on a `browser_time` line of its own with
`absorbed: "create_race"` and `billable: false`, and in `infra_usd`. A bill for the run's task is its billable lines,
which leave it out:

```json
{ "meter": "browser_time", "model": null, "provider": "browserbase", "charged_by": "browserbase", "quantity": 60,
  "unit": "second", "basis": "estimate", "attempt": 1, "billable": false, "absorbed": "create_race", "usd": 0.002 }
```

A paid tool call the run ended with no figure for is the infrastructure's too (`runusage/12`): one cut while it was out
(by a stop, or by a claim lost mid-call), or settled with no cost (a monid run that said none). Its provider may have
billed it, and nothing says what, so no one is billed for it, and never at its hold. It is on a `tools` line of its own
with `absorbed: "cut_unpriced"`, `billable: false` and `usd: null`, with `held_usd` beside it: what the run's cap held
for its calls, summed (null for a run with no cap). A hold is the most the cap let the calls spend, never their cost. A
provider charge read back later (a fal job's receipt) books on the call's own line as before, and the call is no longer
absorbed. While the run is at work a call still out stays on its provider's line.

```json
{ "meter": "tools", "model": null, "provider": "monid", "charged_by": "monid", "quantity": 1, "unit": "call",
  "basis": "estimate", "attempt": 1, "billable": false, "absorbed": "cut_unpriced", "held_usd": 0.003, "usd": null }
```

A model request can end with no figure too: its provider broke the answer off, or answered and reported no usage. Its
`tokens` line stays billable, with `usd: null`, the known part in `so_far_usd` and the request in `unpriced`, and says
`held_usd` (`runusage/13`): what the run's cap counts for the requests in `unpriced`, summed, null when one was held at
none (a run with no cap, or a model whose requests were never metered). `so_far_usd` and `held_usd` together are what the cap counts for the line. It is never a cost, and the run's
`billable_usd` stays null. A price that comes later is in `so_far_usd` or `usd`, and no longer in `held_usd`.

The attempts live in the store's `run_attempts` table: one row per claim, written in the claim's own transaction. Each
row holds the claim's turn and attempt, and `cause`, which says why the attempt before it was cut:

| `cause` | What cut the attempt before |
| --- | --- |
| `drain` | Its runner closed (SIGTERM) and handed the run back, including a run whose own process died while the runner closed (a machine that stops may signal every process in it). |
| `crash` | Its lease ran out and nobody said why (its runner died). |
| `lease_lapse` | Its runner was still there but could not renew the claim in time. |
| `retry` | Its loop ended interrupted on its own, and the run was released to be tried again. A stopped run whose end was refused is no cut: the claim that retries the end runs no turn, so it starts a new one and redoes nothing. |

A claim whose run process died (a signal, the kernel's OOM kill, a crash, or a hang its runner killed) and was handed
back to resume from its journal is a `retry` cut. Its row also says how the process died, in `died` (`oom-kill`,
`signal`, `crash`, `hung` or `gone`). The release writes that in its own transaction, and a release whose claim was
fenced writes nothing. Each claim counts the `died` rows of the run's current turn in its own transaction. So a turn is
resumed after at most two deaths, on whichever runners they happened, and a runner's restart forgets none of them. The
turn's third death ends the run failed, in words that name its cause. A claim that starts a new turn (a person's next
message, a resume after a park) starts at none, so deaths in a turn long past never end a run now. Postgres gets the
column from migration `0041_run_attempts_died.sql`, which is additive. It adds the column and its check `NOT VALID`, so
the migration's transaction scans no rows; the server validates the check after that transaction commits, in its own,
which blocks no claim or release. A SQLite store gets the column at the server's open, and a runner waits for that
server.

A claim whose step the store failed is handled by what the store's own error says, read where the run's journal threw
it. pi fails its Session on any storage error and says only "Session failed after a storage error", so the runner keeps
the store's error as it passes. A fault a retry can mend hands the run back to resume from its journal, as a `retry`
cut with `fault` set to `store`. Those faults are a deadline (a transaction or statement past it, a session the database
ended, a connection not made or not free in time), a lock or conflict (lock timeout, deadlock, serialization failure,
SQLite busy), a statement or commit left unanswered, a Postgres connection error (`08`, `53` such as too many clients,
`57P01`-`57P03`), or a lost network connection. The `fault` rows of a turn are counted the same way as its `died` rows,
in the same statement but apart: a turn is resumed after at most three store faults, and the fourth ends the run failed,
in words that name the store's error and the count. A fault no retry mends ends the run at once, in the store's words: a
row the store's constraints refuse, a schema this build does not know, a store this process can no longer reach, or any
error the runner does not know. This holds whether the loop threw or pi's Session closed first; before, a Session that
closed on a store fault was handed back for ever, fatal faults too. A hand-back carries one cause: when the run's process
died, `died` is set and `fault` is not. Postgres gets the column from migration `0042_run_attempts_fault.sql`, additive
in the same way as 0041; a SQLite store gets it at the server's open, and a runner waits for that server.

A claim that resumes a cut turn (a takeover from a lost runner, or a hand-back) of a run that had a sandbox starts the
sandbox at the claim, not at the run's first tool call that uses it, after letting the earlier claims' machines go. When
the provider refuses that start, the run is handed back as a `retry` cut with nothing of the turn written on the claim.
A refusal here means the provider was at capacity, could not be reached past the launch's tries, kept rate-limiting it,
or refused it for any other reason, its image included. The run is claimable again 30 s later, then 60 s, then 120 s.
The fourth refused start in a turn ends the run failed, `computer_unavailable` in the server's words, as a first claim's
refused start ends it. These hand-backs count with a turn's self-closed Sessions, in the store's count of `retry` cuts
with neither `died` nor `fault`, so no new column is needed. A computer this server can't offer, or one lost past its
recreates, still ends the run at once. A runner's `computerBackoffMs` option sets the first wait.

A turn is the work one claim starts afresh: the run's first, a follow-up's, or a resume after a park. A claim is a redo
only of the claim it takes over, and only when that claim wrote its row. A runner of an earlier build, running beside
this server through an upgrade, writes none. When the claim after it takes over, it starts a new turn, so no earlier
recorded turn is read as redone.

Each part of the usage is matched to its claim this way:

- **Journal entries:** a claim's entries start at the run's next entry id at the moment it claimed. Anything written
  before the run's first recorded claim belongs to no attempt and stays billable, unless that claim was the run's first.
- **Browser charges:** a charge whose booking a later claim recovered is the attempt's that wrote the charge, matched
  by its ref.
- **Computer time:** a computer's time is split across the claims that held it, by each claim's window on the store's
  clock. A computer kept across a park is billed by the claim that resumed it. Its `unheld_quantity` is spread over those
  windows by their share of its life.
- **Computer intervals:** each record's own `attempt` is the claim that made the computer.

Each model request a claim sends to this server's model gateway carries the run, turn and attempt as LiteLLM's
spend-logs metadata, in the header `x-litellm-spend-logs-metadata` (LiteLLM v1.110.0 and later). For example:
`{"agentrun_run_id":"run_…","agentrun_turn":1,"agentrun_attempt":2}`. The attempt also goes as a request tag, in the
header `x-litellm-tags` (`agentrun_attempt:2`): LiteLLM keeps a request's tags on the row it writes for a failed request,
where on its Responses and Messages routes it leaves out the spend-logs metadata, and a stream its provider ended part
way is such a row, with spend. A gateway's spend logs can then be matched to the run's lines call by call. "This
server's model gateway" means `AGENT_MODEL_BASE_URL`, or `ANTHROPIC_BASE_URL` on its origin. Both headers are sent on the
routes of pi, Claude Code, Codex and OpenCode. Neither is ever sent to a vendor's own endpoint.

### Computer time

A computer's time is priced the way providers bill it: by what the computer holds (its vCPUs, its memory, its GPUs, its
disk), for as long as it holds them. There are no sizes. Copy your provider's per-resource rates from its price sheet
into these settings on the server, each in US dollars, `<PROVIDER>` being the provider as the agent's computer setting
names it and `<GPU_TYPE>` the provider's own GPU name, both in capitals with every other character an underscore:

| Setting | Price of |
| --- | --- |
| `AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_<PROVIDER>` | one vCPU for one second |
| `AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_<PROVIDER>` | one GiB of memory for one second |
| `AGENTRUN_COMPUTE_USD_PER_GPU_SECOND_<PROVIDER>_<GPU_TYPE>` | one GPU of that type for one second (`..._DAYTONA_H100`) |
| `AGENTRUN_COMPUTE_USD_PER_DISK_GB_MONTH_<PROVIDER>` | one GB of disk for a month of 730 hours |

A price sheet that quotes by the hour divides by 3,600 (a vCPU at $0.0504 an hour is `0.000014`). What a computer holds
is its provider's own figure where the provider's answer gives one (Daytona: vCPUs, memory, disk and GPUs; Agent37:
vCPUs, memory and disk; E2B, Fly and Render: vCPUs and memory), else what its create asked for. Modal reads no size back
and bills a sandbox by its use up to the limits its create set, so a Modal computer holds those limits (2 vCPUs and
4096 MB unless the spec asks other sizes), the most its time can bill. One list price is built in, Archil's ($0.055 a vCPU-hour, $0.020 a GiB-hour), and a setting
wins over it. A provider that bills nothing (`docker`) is $0,
a resource set to `0` is $0 (its time booked at $0, its line `estimate` with `usd` 0), and with no setting a resource
is unpriced.

- **Priced:** the run's ledger holds the computer's time under the run's `max_cost_usd`, one stretch of 5 minutes ahead,
  as a browser's time is held. A computer the claim makes while the run is set up (a desktop or a phone, and a sandbox
  something needs then) is made before its cap can judge anything:
  its first stretch is held as soon as the cap can, so the run's first model request is judged beside it, and a cap
  with no room parks the run there for a raise. A computer made later in the run (a sandbox, made at the run's first
  tool call that uses it, and a new sandbox in place of a lost one) has one stretch at what its create asks for held first, and a cap with no room for it makes nothing: the run fails in
  the cap's words. Each stretch the computer ran is booked (its provider is owed it, so it is never refused) and the
  next one held, the booked stretch's hold given back first so the cap never counts a stretch twice; a cap with no room
  for the next pauses the run, as a paid tool call's refusal does, and a raise lets it go on. Before the run's end or park is written, the time since is booked and the hold let go, so the end's `cost.usd`
  holds all of it. The booked time is in the run's `cost.usd` and on its `compute_time` lines.
- **Unpriced** (no setting, or a figure no one said): nothing is held or booked, and nothing is refused. The computer
  runs outside the cap, as a tool call with no price does, and its `compute_time` lines say `unpriced`. An operator who
  sets no compute price keeps exactly the behavior before these settings.
- **Not held by any claim:** a computer kept past its claim for a follow-up, one deleted after its run ended (the
  seconds between the end's booking and its delete included), and one whose delete failed run on with no claim to hold
  them. Their time is on the usage read (`unheld_quantity`, and the
  interval's `booked_seconds` beside its life) but in no cap and no cost: check `computer_intervals` for such a computer.
  On a provider that bills nothing (Docker) both are 0: its time costs nothing, held or not.
  A computer a later claim takes back is held again from then on.
- A run whose process keeps no ledger here (a runner of its own with no run ledger) holds and books nothing, as if
  unpriced.

## Spend cap

A run may name `max_cost_usd`, an agentic run or a workflow run ([below](#a-workflow-run-under-its-cap)). A run that names none takes its agent's default,
the `max_cost_usd` of the revision it runs, kept with the revision; a run's own cap wins, since its caller chose it. A
definition's `max_cost_usd` above 0 sets that default, and 0 clears it (no default); anything else is `422`. An edit that
leaves the field out keeps the agent's default, as it keeps its harness and place: leaving a field out never removes a
spend limit. A workflow definition keeps one the same way. The cap is checked in the run's own process
before each model request, the agent's and a compaction's alike, on every harness: what the run has spent so far, plus
what each request still in flight is held at, plus the most this request can cost must stay within it, or the
request is not sent and the run pauses ([below](#a-run-paused-at-its-cap)). The cap is a hard stop for everything but
two charges that can pass what they were held at: a monid call priced by usage, which can pass monid's estimate
([monid](#monid)), and a fal job, booked at the units its output states, which can pass those its input asked for. Either
is booked as charged; when that takes the run past its cap, the run stops at once in the cap's words, nothing run after
it, and below the cap the run goes on. An MCP tool counts only at the price saved for it (its server's `prices`); one with none is
not metered and bills its own account outside the cap. fal is counted: a job sent to a fal server (one saved with the
toolkit `fal`, or at `mcp.fal.ai`) through `run_model`, `submit_job` or `submit_jobs` is priced before it is sent, at
fal's unit price for its endpoint (the server's own `get_pricing`, read with the run's credential and kept five
minutes) times the units the job's input states: its images, their megapixels, its text's characters, the seconds it
names (only on an endpoint whose input sets the length fal bills, such as Kling's or Veo's `duration`, and only in
that field), or, for dubbing, lip-sync, voice isolation and speech-to-text, which fal bills by the length of the media they
are given, that length, read from the file first. A length fal rounds up is rounded up the same way: a talking head's
voice to whole seconds, ElevenLabs Music and dubbing to whole minutes. That price is held under the cap, a
job the cap can't take is refused before it is submitted, and the job is booked as the run's tool cost, charged by the
server, with the price and the count it came from. It is an estimate at fal's list price, not fal's invoice: fal
reports no cost for a job, and a minimum charge or a discount `get_pricing` does not list is not in it. Where fal's rate
depends on a setting and `get_pricing` states one rate (Ideogram v3's and Ideogram character's `rendering_speed`,
Veo's audio and resolution, Kling v3's audio and voice control, sync-lipsync's pro model, Nano Banana Pro's and Nano
Banana 2's resolution, web search and thinking, Fabric's resolution), a job is priced at `get_pricing`'s rate times the ratio fal's model page gives its
settings, a setting it leaves out at its default, plus any charge the page adds per unit (a web search, per image).
Where the page and `get_pricing` disagree, the higher is held. The endpoints of those families (Ideogram v3 and
character, Nano Banana Pro and 2, each also served as a Gemini image preview, Veo 3 and 3.1, Kling v3, sync-lipsync v2,
Fabric 1.0) are each decided: priced by their settings or at one rate. Some of their video endpoints have no reader for
the length fal bills (the changelog lists them). A missing price or unit count leaves a job's charge unknown.
That includes a length that cannot be measured, a rate that depends on an unknown setting, or an image count the
prompt can change. For a capped run, a mixed `submit_jobs` batch holds the priced jobs in full, plus up to $3
per unknown job with a minimum of $0.01 each. The cap counts that hold when the charge stays unknown.
Usage shows an unknown cost until fal reports a charge. A completed result can supply its `usage.cost` or
billable units at an established unit price. The first report replaces the unknown amount on the original
job, even if the job resumed on a new runner. A result read's own fee never changes the job's charge.
A price saved for a fal
tool takes the place of this. A request costs its input, plus the output it
is sent with at the output price, plus any fee its tokens do not show (below). Its input is priced at its worst case:
every input token at the higher of the input and cache-write prices, since the provider may bill any of it as a cache
write and a cache can miss at any request. So no request passes the cap, a cache miss included: a request costs at most
what it was held at. A request whose cost never comes in (cut, stopped, lost) counts at that hold, in this process and
after a restart alike. A run whose requests read the cache spends less than its holds, so it pauses before it has
spent its whole cap; output is clamped to what is left after the input (below), so a run is parked only when what is
left cannot pay its next request's whole input and a least answer.

Near its cap, a run's model is told once to finish: when what is left (the cap less what was spent and what is still out,
counted as the wrap-up below counts it) is under three times the run's typical request, the next request of the run's own model carries
"About $X left of this run's budget: finish now with your answer." at its end, and the Timeline shows it as the server's
row ("AgentRun: About $X left …"). The typical request is the median of the run's own model's priced requests after the
first (the first writes the cache), else that one, else, while nothing is priced, the next request at its input and a
4,096-token answer (never its whole output allowance: a $1 run on Sonnet 4.5 is not told at its start); side calls on
another model and paid tools count in what is left, never in the typical request. Told while nothing is priced (a small
cap, due at the run's first request), the words say the budget instead, on every harness: "This run's budget is about
$X, enough for little work: answer as soon as you can." On pi the words go into that one request's context;
on claude-agent, codex and opencode the model proxy adds them to the body (after everything the CLI sent, so its cached
prefix is unchanged). Neither CLI nor pi keeps them in its transcript, and no message is queued, so nothing runs after
the model's answer. Once per cap, across restarts; a raise re-arms it. The note also comes due, if it has not already,
on the request whose tool call would be refused now (the wrap-up below: what is left no longer covers what the run keeps
back to answer), so the note tells the model what is left no later than its tools stop.

A capped run also stops calling tools before its cap stops it. It keeps back enough to answer: one typical step (its own
answers' typical cost) and one final answer at its least, as the cap prices the main model's next request. Once what it
has spent, plus what is still out (each request in flight in any of the run's sessions, its own model's, a paid tool
call's or a decision's, at the lesser of its hold and one typical step + the least answer, plus, while any is out, one
typical step + the least answer for the conversation waiting on it, never more than their holds at worst case; a step
that stays held at its hold: a browser session's open reserve, and a pending paid step, such as a queued job whose call
has returned and whose quoted hold is close to what it bills), leaves less than that, the run's tool gate
refuses every call a model makes, in every conversation of the run, on every harness, before any setting or approval
is read, with one fixed text: "Budget nearly spent: stop calling tools and answer now from what you have. This call was
not done. Don't decline the task because of the budget: give the most useful short answer you can, and if the full task
needs more, say what raising the run's budget would add." A call that
would open a child conversation is refused the same way, so no new one starts. Nothing in flight is cut: a child still
working gets the same refusal on its next call and answers, a call a running tool makes is that tool's and runs, and
model requests are judged by the cap as before, so the run's final answer still lands. The cap stays the last line: a
request that does not fit what is left is refused as above. The figure is read from the run's booking records at each
call, never kept in memory, so a restart or a claim moved to another runner holds the same line, and a raise moves it.
Several requests out at once hold far more than they cost: a fan-out of children each streaming at once keeps room for
each of them to take one more step and answer, and for the conversation waiting on them to answer after, never for the
whole room the cap holds for each, so a child's reads
beside its siblings' requests go on while the run has spent a fraction of its cap. The cap still holds each of those
requests at its worst case: if they do spend it all, the next request that does not fit waits for them, then is refused
as above, and the run pauses for a raise. A simple run, with nothing else out, uses its cap up to its last step and answer. The run is
told what is left (its wrap-up note, above) no later than its first refused call. Its one known miss: a request that
writes to its max output can still leave no room for the answer; then the run pauses for a raise rather than overspend.

Under a cap each request is limited to the
output tokens what is left of the cap can buy, thinking included, never more than it asks for or than the model's
ceiling (its max output tokens, else its context window, clamped to what the window leaves): on pi through the request's
own options (its max tokens, and on Anthropic's API its thinking budget), on claude-agent, codex and opencode written into its body
by the model proxy (`max_tokens` and `thinking.budget_tokens`, or `max_output_tokens`). The limit is what it is held at,
so the cap stays exact. A request is refused only when what is left cannot buy its least: 1,024
tokens for its answer (what it asks for, when that is fewer), and when it thinks, the provider's least thinking budget
where thinking takes one (Anthropic's, 1,024, the budget squeezed to it at the least) or else its thinking level's
budget, since its reasoning then shares the limit (minimal 1,024, low 2,048, medium 8,192, high 16,384). The input bound is one token per UTF-8 byte of what is sent (a byte-level tokenizer never makes
a token of less than one byte), each image counted at what its model's provider bills it by its size in place of its
base64's bytes, plus what the provider adds server-side (a tool-use prompt), from the same table the model proxy of
claude-agent, codex and opencode uses; there the proxy measures each request's body. On codex and opencode (the
Responses API) the text the model reads as it is (a message, a call's arguments, a tool's output, a reasoning summary)
counts at its own bytes, not the JSON escapes around it (`\"`, `\n`), which no token is billed for; tool definitions and
encrypted reasoning keep every byte. For a model whose tokenizer is o200k_base (gpt-4o and later, the o-series, on
codex and opencode, and on pi and claude-agent through serve's translation), each request is also counted on the host
with that vocabulary, plus a stated margin (10% of the count, 16 tokens an item, 256 a request), on every route and with
nothing asked of the provider, and its bound is that count when it is below the byte bound. On a route straight to Anthropic
(`https://api.anthropic.com`, on pi and claude-agent), each answer request is also counted by Anthropic's own free
token count (`POST /v1/messages/count_tokens`, with only the credential and version headers, and never through a
gateway or any other base), and its bound is that count plus the tool-use prompt when that is below its bytes. A count
that fails or takes over 3 seconds leaves the byte bound; the request is never held up or refused for it. On any route
with no count (a Claude model through a gateway), a Messages request on pi or claude-agent that carries the session's
last answered request unchanged, apart from the messages it adds, is bounded by what the provider billed that request's
whole input at (its answer's input, cache read and cache write tokens) plus the bytes of the messages it adds, each
image among them at what it is billed as, when that is below its byte bound: the earlier request's system prompt, tools
and messages bill alike in the later one, and what it adds is bounded as the byte bound bounds any body. A request that
differs in anything else, or adds a document, keeps its other bounds. On codex and claude-agent, a process that takes a
run up bounds its first request the same way from the run's records, which keep each request's item count and a hash of
what it sent, never its text.

**The smallest cap that works.** The byte bound reads text as about two to three times the tokens it is billed as, and a
step is sent only when the run's spend plus that step's least (its whole input bound at the cache-write price, and a
1,024-token answer) fits. So a small cap pauses a run well before it has spent it. Measured on a pi desktop run on Sonnet
($3 / $15, cache write $3.75, cache read $0.30 a million) through the dispatch's own system prompt and tools (read,
write, edit, the desktop's and `codemode`, with the desktop skill named in the system prompt), five requests (four
screenshots, then the answer), spending about $0.04 in all. Through a gateway the first request's byte bound is 10,739
tokens, the server's note that the desktop's disk is not the run's files among them, so it needs $0.056; each later request is bounded by the last one's bill and the bytes it adds, so the whole run
needs $0.082;
straight to Anthropic the count is one recorded from a real desktop run on Sonnet (3,146 tokens at first), and the note,
placed after the count, adds its byte bound (371 tokens), so it needs $0.031 and $0.083:

| Route | First request needs | Five-step run needs | Each further step |
| --- | --- | --- | --- |
| Through a gateway (OpenRouter): the byte bound, then the last bill | $0.06 | $0.09 | about $0.012 |
| Straight to Anthropic: Anthropic's count | $0.04 | $0.09 | about $0.012 |

A claude-agent run's first request is of the same size (the pinned
CLI's measured 6,926 bytes with five tools: $0.04 for its first request through a gateway). A cap below these pauses at
once with `Not sent: ... the next step needs at least $X`, and a raise to that figure sends it on. A run a cent under the
five-step figure does not get every step: straight to Anthropic it parks before its last step, its words naming that
figure; through a gateway ($0.08) the wrap-up refuses its last screenshot, the answer's request carries the refusal in
place of a screenshot and fits, and it answers.
`packages/serve/test/cap-minimum.test.mjs` holds these figures to what the cap does. A request in flight holds what it was admitted at until it answers, so requests
sent side by side cannot pass the cap together. Spent so far is read from the run's store each time its process starts, so it
survives a restart, plus each response since, and with them each charge a paid tool booked (a monid endpoint's call, which is itself
refused once the spend reaches the cap; see [monid](#monid)).

The `browser` tool's session time is held the same way, before it runs, so no browser minute passes the cap. Its next
stretch is the most a session can run before the run can check again: the provider's minimum (what its release may top
it up to), pi-browser's idle window before it releases a session nobody calls (180 s), and 30 s for that release to be
confirmed at the provider; at Browserbase's price, 270 s or $0.009. Before each browser call, the call is held at what its
session ran since its last charge plus two stretches (one for the call's own time, one for a session it opens): spent, plus
every hold, plus that must stay within the cap. Otherwise the call is not made: the model gets the cap's words
(`spend_cap_reached: Not sent: this run has spent $X of its $C cap, and the next step, this browser call, could cost up to $0.018 ...`), and
the run's session is released.
A session's first charge moves one stretch of its call's hold to the session, held until its release is booked, which
covers its idle time, its top-up and its release; each call's charge comes out of the call's hold, which goes when the
call returns. So what the run spent plus what it holds stays within the cap through a session's create, its calls, the
idle time between them and its release. A session a create's lost answer left to a release after the create deadline is
held for that deadline and a stretch until its release is billed. Across a restart of the run's process, every session
custody still tracks (kept, unreached, still releasing) is held from the reopen, at a stretch beside what it ran since
its last charge, and one kept is released an idle window later unless a call uses it. Four
things can still pass the cap, each by what it ran over, booked and shown: a single browser call that runs longer than a
stretch, a release that takes longer than 30 s to be confirmed, the time a run's process was down while it held a
session (spent before any process could hold it), and a browser no session held (below). A session whose release is never confirmed is billed in full
(what it ran and its minimum) when the run gives up on it. When the run is let go, its sessions are released and their
last charges booked before its process exits. Then, when the run ends, is stopped or parks, every browser at its vendor
that carries the run's labels and the claim's epoch and that nothing the run holds names (not a session's browser by id,
nor one whose tag a session still being created owns) is released: one a create made and then lost, kept by its
recovery because another create's browser was answered, is such a browser, and it would otherwise run to the vendor's
lifetime. What the run holds is read once the vendor's list has answered: every browser its custody held in this process
counts, released since or not, so one the vendor still lists a moment past its own release is billed by its own record
alone, and a browser whose create this process still has in flight is left to that create and named. A release by a
session's tag that ends such a browser beside the session's own (the vendor already lists it) charges it there. Either
way its time, from when its vendor listing says it was made, is charged on the run with the rest (one whose listing
gives no time is charged unpriced, never $0), under one key per browser (`unheld:<id>`), so whichever release sees it
end charges it once and a reopen books it once. The let-go records each such browser on the run's root before its
release is sent and charges and says it in one commit once that release answers, before the next is sent, so a process
that ends, or a release that does not answer, leaves every released browser charged and said, or recorded; the next
claim's open charges and says a recorded one: to when that claim's sweep of the run's older-epoch sessions answered,
where that sweep released it, else to when its release went out (one its vendor says still runs is released then and
charged to then). A release cut at its bound (a session's own release that never answers) releases these browsers
too, before it says the cut, so a hung release leaves none of them to the vendor's lifetime; one both the cut and the
release it cut see is charged once. The run's timeline and its root record say it, one line per browser: `AgentRun: Released 1
browser a create race left running (…); this run did not hold it, and its time is booked on the run and absorbed, not
billed.` On the run's usage that time is a `browser_time` line of its own, `absorbed` and not billable ([Attempts: what
the infrastructure redid](#attempts-what-the-infrastructure-redid)). A browser of another run, or of a later claim, is
never touched.

A computer's minutes (a sandbox's, a desktop's or a phone's) are billed by its provider to your own account there, and
AgentRun does not count them yet: they are in no run's cost and are not held against its cap.

Under a cap, whatever cannot be priced is refused, never passed as $0, and the run ends `failed` with
`spend_cap_reached`, since no cap would send it:

- A model serve has no price for (a gateway id pi-ai's catalog does not know, with no `AGENT_MODEL_PRICE` and no `AGENT_MODEL_PRICES` entry): its first
  request is refused before anything is sent, and the run ends `spend_cap_reached` at $0. With no cap its run's cost
  reads `null`. A model the catalog lists at $0 is a known $0, and passes any cap.
- A model whose output is priced and that names no output ceiling (no max output tokens and no context window): nothing
  bounds a request. One whose output costs nothing at every price tier keeps a known worst case, and passes.
- An input that could not be measured.
- A spend no one knows: a cost that is not a number, a cost still pending, and on pi a request a stop or a crash cut
  with no held figure (below). Every later request of the run is refused. `claude-agent` and `codex` runs also continue
  after a cut, at the worst case the cap held, as pi does.

A request you stop counts what it streamed plus up to 1,024 output tokens the provider may have produced after the last
word we read; never more than it was held. That is its input bound and each byte of content it streamed (its text,
thinking and tool calls on pi; on `claude-agent`, `codex` and `opencode`, the text, reasoning and tool-argument deltas
the response sent, never the provider's framing around them, which runs to about 12 bytes a character on the Responses
API and 24 on the Messages API) as a token, plus 1,024 tokens of output (`STOP_ALLOWANCE_TOKENS`), at the model's price, and at most
the worst case the cap held for it. The cut stream's own usage is never read: it is not what the provider billed (the
Responses API reports none until the end, and Anthropic's output count comes at the end). The 1,024 tokens are a stated
bound, as the native search allowance is: a provider that went on producing for longer after the stop could bill past
what is counted. A request that ended on an error after its response began (an overload part way, a reset), or a summary
that failed, still counts at its worst case, and so does a request cut by a crash (its process gone mid-request). A
request stopped before the provider's first header counts its input and the 1,024 tokens, on every harness.

Reasoning the provider never streams counts too. A model whose reasoning streams only as a summary (the Responses API's
reasoning; Claude 4-class thinking, and redacted thinking) or not at all is billed for far more than the summary's
bytes, so a stopped request that reasons also counts the part of its reasoning budget that did not stream: input +
streamed + 1,024 + max(0, reasoning budget - reasoning streamed), never more than the hold. Reasoning streamed is its
thinking's bytes on pi, and on `claude-agent`, `codex` and `opencode` the bytes of the reasoning events the response
sent (a thinking delta, a reasoning summary delta); answer text never stands in for it. The budget is its effort's or thinking
level's (minimal 1,024, low 2,048, medium 8,192, high 16,384; on Anthropic's API, the `budget_tokens` it was sent with).
A Claude model whose thinking is adaptive (pi-ai sends every current one `thinking: {type: "adaptive"}`, no budget) thinks
within its output limit as it sees fit, so on pi it counts that limit less 1,024 tokens, as `claude-agent` counts
`max_tokens`, and is sent the limit it is held at. With no effort or level given, on an API whose model then reasons at
its own default (OpenAI's), it counts its whole output limit, the conservative side; with thinking off on Anthropic's
API, none, unless the model thinks adaptively at any level (pi-ai's models with mid-conversation effort). On
`claude-agent`, every request that thinks counts its budget, since Claude 4-class models stream only a summary of their
thinking; thinking that streamed is subtracted, so a stop after a budget's worth of visible thinking counts nothing on
top. The figure is an estimate: an effort's budget is not a limit the provider keeps, so a request can reason past it.
It is bounded by the request's hold, and its real usage replaces it when that comes.

So on a model whose thinking is adaptive (every current Claude model, on pi and on `claude-agent`), a stopped request
counts up to its hold: the provider is given no thinking budget, and what streamed says nothing of the thinking billed.
That whole budget is the safe figure, kept on purpose: the stream reports the thinking billed only on its final
`message_delta` (`usage.output_tokens_details.thinking_tokens`), which a stopped stream never receives, and the live
`thinking_delta.estimated_tokens` is a display hint that can under-count. Under a cap with little left beside that hold,
the request after the stop can be refused, and the run then pauses for a raise.

On pi the figure is written on the request's start mark (`agentrun.request_started`, its worst case) and on the end mark
of one stopped (`agentrun.request_ended`, what it counts at), as `heldUsd`; on `claude-agent` and `codex` on the
request's `runner.request` record (its worst case) and, for one stopped, on its `runner.turn`. A later process counts it
the same: a capped run stopped and sent another message, or opened again after its process died, goes on while its cap
allows. A cut request from a store written before serve kept the figure has none, and is a spend no one knows.

A refusal says so in plain words, with the numbers, on its timeline row and on the run's `pending` (or, for a refusal
no cap fixes, its error), as a person who has never seen a model request reads them: "Not sent: the next step needs at
least $0.03, and this run's cap is $0.01. Raise the cap to at least $0.03 to continue.", and once a run has spent:
"Not sent: this run has spent $0.45 of its $0.50 cap, and the next step needs at least $0.03. Raise the cap to at least
$0.48 to continue." What was spent, and what steps still running hold (named when it is a cent or more), read to the
nearest cent ($0.0237416 reads $0.02); a spend above $0 that rounds to $0 reads "less than a cent" ("this run has spent
less than a cent of its $0.105 cap"), never "$0"; the exact amounts are `pending.spent_usd`. The cap to raise to is what was
spent, what steps still running hold, and the next step's least, rounded up to the cent so that it is enough. The words
name no model. The refusal's timeline row is an `error` row with
`paused: true`: the request was not sent and the run waits on a raise, so it reads as a pause, never as a failure. The error's code is `spend_cap_reached (out of budget): ` before those words: pi-ai's
retry reads only an error's text, and takes "out of budget" as final whatever digits the words hold. A request the cap
refused was never sent: the run's usage counts no request for it, and a run whose only request was refused says "no model
request sent". A reply the limit cut short says so on the run's timeline: "The reply stopped at 1,500 tokens: all that
the $0.15 left of the run's $0.50 cap could buy."

### A limit on free requests

A request on a free model costs $0, so no dollar cap can stop one: a free model is one whose catalog price is all zeros
(an OpenRouter `:free` model and the like, as `harnesses[].free_models` lists them; an OpenRouter router is none, since
it bills the model it picks), with no fee beside the request. Its provider's shared daily quota is what a looping run
burns. So a run has a limit on those requests: 60, or `AGENTRUN_FREE_MODEL_REQUESTS` (a whole number above 0; anything
else refuses the server's start and the runner's). ChatGPT-plan requests and [Ollama's](#on-this-machines-ollama) don't count. Capabilities'
`limits.free_model_requests` says it, and the console says "free model: up to 60 requests" beside the cap of an agent
on a free model. A run may make that many; the next is not sent, and the run ends `failed` as one its
cap ends, its error `spend_cap_reached`, `limit` `requests` (a dollar cap's end says `limit` `usd`): "Not sent: this run
reached its 60-request limit for free models." (the number is the limit). No raise lifts it, and it holds capped or not, on every harness: pi, claude-agent, codex, opencode and a
workflow's agent nodes. Every such request of the run counts, its own model's, its subagents', its side calls' (a
compaction, a title), and one a crash cut, which is booked at $0, a known cost; a paid request, a paid tool call and a
workflow's decision never count, and are never refused by it. The count is read from the run's booking records at each
request, so a restart or a claim moved to another runner keeps it.

An agent's own `max_requests` is a lower limit of the same kind, in the same words. It counts everything the server's
limit counts and a local model's requests (Ollama's) too: the only limit a run on Ollama meets besides its turns.

### A run paused at its cap

A refusal for room (what is left of the cap cannot buy the next request's least) pauses the run instead of ending it: the
refused request was not sent, so the cap holds, and a higher cap would send it. The run is `input_required` and
`waiting`, `error` null, with `pending: {kind: "budget", cap_usd, spent_usd, needs_usd, least_cap_usd, suggested_cap_usd, said, at}`:
its cap, what the cap counted as taken (spent, and held for requests still answering) and the least the refused request
needs (a cap above their sum sends it), what a new run that carries the same input needs for it (`fresh_needs_usd`, never
below `needs_usd`; absent when it is not known), the least cap that sends it, the raise it is offered, the refusal's words above,
and when it came. `least_cap_usd` is the very figure the words name ("Raise the cap to at least $X"), in whole
cents and above the cap, carried from the refusal that wrote them, so a client shows it without parsing the sentence. The
offered raise, `suggested_cap_usd`, is `spent_usd` + 10 × `needs_usd` rounded up to a whole dollar, and always above the
cap, so a `PATCH` with it (below) resumes the run; it is absent with the other figures. The figures come from the refusal's own start mark, so a
server started again says them too, shown as `cost.usd` is (to a millionth of a dollar), except `spent_usd` once the paused process is gone: the refusal counted requests
still answering at what it held for them, so then it is the store's spend, when that is lower, and `suggested_cap_usd`
follows it. The refusal's words (`said`) keep its own figures. Its timeline shows the refusal's row, the server's `phase` row "Paused at the run's cap" (`origin` server, its id
ending `:note`, so it is no message) marked `paused` (never an `error` row; it stays once the cap is raised, as the
run's history), then a waiting row: "Waiting for you to raise the
cap", and no more: the words are `pending.said`'s, which a client shows once. The
webhook's `run.needs_input` says `pending.kind: "budget"`. The run is parked while it waits: no runner holds it,
so a paused run holds no place, and a server started again reads it paused from its store. A message to a
paused run is `409 budget_reached`; a stop does nothing more, and a cancel ends it `cancelled`. Only a refusal for room
pauses a run: one no cap fixes (above) ends it `failed`, as does a cost found past the cap after a response.

A paid tool call (monid's run, a search or a fetch through Parallel, browser time) that the cap refuses for room pauses
the run the same way. The call is not sent, and its result says so in the cap's words. The model's next request is
refused in those words, so the turn ends there and the model gets no turn to work around it. The run's `pending`
holds what was taken (`spent_usd`), the call's hold as what it needs (`needs_usd`), and the raise it is offered. A
raise sends the run on, and the model makes the call again if it still needs it: each call the model makes is one
call, and nothing is retried for it. The refusal answers that turn's next request alone: a stop in between, then a
message, starts a turn that is judged as any other. A paid call refused because what the run has spent is unknown
still ends the run `failed`.

`PATCH /runs/{run_id}` with `{max_cost_usd}` raises the cap, and only raises it: the new cap is above the run's current
cap, its last raise included, by more than a float's tail (1e-9; `422` otherwise, and for a run with no cap;
`409 not_continuable` for an ended run). A workflow run's raise is [below](#a-workflow-run-under-its-cap). The same raise sent again (a retry), within that tail, changes nothing and
answers as the first did. The raise is a command row in the store, which the run's runner reads. A run paused at its cap goes on: the answer is
`{run_id, max_cost_usd, resumed: true, status, state}` at once, and a runner claims the run again and resumes it from its
journal under the new cap. A raise for a run a runner holds now takes effect from the run's next step: a step already
under way keeps the cap it was admitted at, and the answer's `note` says so. A run a person stopped takes no raise
(`409 not_continuable`): send it a message to go on, then raise its cap.

A request carrying a native web search tool reads pages into its input that its body does not hold (the provider bills
them as input): under a cap its input bound is its body's plus an allowance. Claude's own search, an explicit `native`
pick, does not run under a cap: each search has a per-use fee the cap cannot reserve yet, so a capped claude-agent run
picking it is refused, and on `auto` it searches through Parallel on the server's key (a paid call the cap holds) or else
keyless Exa, as a capped codex run does; pi's own search request is held at its context
plus 125,000 (5 searches) and its most fee, 5 searches at $0.01. What the request
cost, booked once it answers, stops the next request through the cap, and a run whose booked spend passes its cap shows
one timeline row saying by how much (`Spent $X, $Y over the run's cap of $Z`, in cents).
Y is X minus Z, or “less than $0.01” when the two figures round to the same cent.

The server also checks the run's cost after each response, as a backstop, and stops a run whose cost passed its cap.
Either way the run keeps the answer it paid for: a run the cap stopped has `result: {output: null, final_answer}`, the
newest answer it received, beside its `error`; one stopped before any answer has `result: null`.

A run's `cost.usd` is $0 before its first model request (a run cancelled before one included), and `null` when a
response reported no price or a request was cut before its end (a stop, a cancel, a crash): no request costs nothing,
but a request of unknown price is unknown, never $0. A stopped request shows `null` whether or not its cap counted it at
its held worst case.

### A workflow run under its cap

A workflow run is capped by the same checks, on the run's one ledger (the kernel cap), each before the paid step is sent:

| Step | Held at | Where |
|---|---|---|
| A model node's request | its worst case, as an agentic run's request | the run's ledger |
| A call node's `llm` call | the same | the same, as a side request |
| A call node's paid tool call (Parallel's search or extract) | its fee | the run's ledger, as an agentic run's |
| A decision on Parallel | its list price for one request, $0.001 | before the driver admits it (`decision-cap.ts`) |
| A decision on Jev | TypeSafe's published price, $0.042 a million input tokens, one token a byte of its state and questions | the same |
| A decision on an OpenRouter Decisions model | its catalog price: per request, per image, per input token, and per output token for the catalog's most | the same |

What a decision charged is booked in the run's store as the cap counted it, so a run opened again counts it once. A step
the cap has no room for is not sent and waits where it stands: the run is `input_required`, state `waiting`, with
`pending.kind` budget and `pending.node` the node's label. A model node's request waits unsent; a call node's call
ends its effect held, sending nothing, and goes again as a new effect once raised, never as the tool's own failure, which
a map that collects failed items would take for an item's; a decision waits before the driver admits it, so it is never
a request asked and unanswered. What a call node waited is not counted against its deadline. A pause holds the run's
process for 10 minutes, then lets it go (nothing in flight but the waits): the run stays paused, and no process is
started for it. `PATCH /runs/{run_id}` raises the cap as for an agentic run, with no follow-up turn: a waiting process
judges its step again under the new cap, and a run whose process was let go is opened again under it, resuming from its
journal, so no completed node is sent again (`resumed: true`, no `message_id`). A capped start is refused before anything is sent, as an
agentic run's is, when a model one of its nodes or `llm` calls runs on has no price here, or a decision pins an
OpenRouter Decisions model the catalog lists no price for: `409 agent_not_runnable`, each in `error.fields` with the
node's label and its fix. A step no cap fixes all the same (a spend no one knows) ends the run `failed`,
`spend_cap_reached`, in the cap's words, after the node's label.

## The faux model

`--faux MODULE` loads `MODULE` in each run's process. Its default export is called for every model request with the
transcript (`context.messages`, pi's messages) and helpers, and returns pi's assistant message:

```js
export default function reply(context, faux) {
  const asked = context.messages.filter((m) => m.role === "user").length;
  if (asked === 1) return faux.message(faux.toolCall("ask_person", { question: "Which region?" }), { stopReason: "toolUse" });
  return faux.message([faux.thinking("They answered."), faux.text("Using that region.")]);
}
```

`startServe({ faux, fauxBrowser, fauxWeb })` also names modules whose default exports give
the `browser` tool's `{ provider, driver }` (`fauxBrowser`, which the CLI takes as `--faux-browser MODULE`; the others are the tests' alone) in place of Browserbase's or Kernel's (pi-browser's fake backend, told the
vendor the run's plane names and the saved sign-in the run was handed: `test/fixtures/faux-browser.mjs`), `web_fetch`'s direct fetch's `{ lookup, fetchImpl }` in place of the system's resolver and
undici (a table of names and pages, `test/fixtures/faux-web.mjs`), and, as `fauxMonid`, the fetch the monid tools send
through in place of monid's API (`test/fixtures/faux-monid.mjs`). Each is honored only with `faux`.

`faux.message`, `faux.text`, `faux.thinking` and `faux.toolCall` are pi-ai's faux helpers; `faux.signal` is aborted when
the turn is stopped. A workflow's model node offers the `submit` tool (in its system message's `toolsAdded`), and
delivers its record by calling it. A module may also export `cost` (`{input, output, cacheRead, cacheWrite}` in USD per
million tokens) to price the faux usage; unpriced, every run's estimate is $0, and with `cost = "unknown"` its usage
carries no cost at all, as from a provider that does not price the model. The tests' module is
`test/fixtures/faux-model.mjs`.

## Safety

- An import (`agentrun-serve import`, and setup's import) cuts secrets out of everything it writes: the values of the
  environment's key-shaped variables and the keys saved on this server, the secrets this server made and keeps (its API
  token, its sign-in secret, and its webhook's signing secret when the seal key opens it; when it does
  not, the CLI's import says so once, on stderr, and goes on), and the keys [secretlint](https://github.com/secretlint/secretlint)'s
  recommended rules find in what it reads (Anthropic, OpenAI, GitHub, Slack and Stripe keys, AWS secret keys beside their
  name, private keys, database URLs with a password, and more). Each becomes `[redacted]`, and the import says how many
  distinct values it removed. Known key formats are removed. Other secrets in your session history, like passwords in
  config files, are imported as they are. So is a key-shaped value this server did not make (a `whsec_` secret from
  another service).
- The decision keys (`TYPESAFE_API_KEY`, `PARALLEL_API_KEY`, `OPENROUTER_API_KEY` as Jev's or OpenRouter's) are never in
  a run's environment or files: a run's process gets on a pipe of their own only those it needs, for its decision
  providers ([decision workflows](#decision-workflows)) and its web tools: Jev's (by its route) for a node that names Jev
  or none, Parallel's for a node that names Parallel or for a `web_fetch` or `web_search` that resolves to Parallel
  ([search and fetch](#search-and-fetch)), OpenRouter's for a node that names OpenRouter. A run that needs none gets no
  pipe.
- `web_fetch`'s direct fetch dials public addresses only, each hop checked and pinned (see [Tools](#tools)): a run cannot reach this
  machine, its network or a cloud's metadata address through it.
- A `browser` session runs at Browserbase or Kernel, not on this machine: a page the model opens is reached from that
  vendor's network, so what the model may reach there is the operator's choice of vendor, keys and project. Its downloads and uploads stay
  in the run's `work/`. An agent's saved sign-in stays at the vendor; this server keeps a sealed pointer to it, which a
  run's process gets over its pipe and its tools and model never see. Anyone holding the vendor's key can open that
  context or profile there.
- A run's live browser view is a full-control credential for its session: once taken over, it drives the browser. Its
  token lives in the run's process, in one 0600 file in the run's directory (never `work/`) while the session is open, and in
  the owner's answer to `GET /runs/{id}/browser`, which takes the owner's password session alone, as the hand-back does. The
  viewer's WebSocket is taken only under the run's path, from this server's own origin, with the owner's session; its page is
  framed by this server's own origin alone; outside a take-over its input is dropped by the run before the browser; the
  vendors' own live-view links never leave the run's process.
- The viewer's code always comes from this server: its page, script and style are the files of the pi-browser this server has
  installed, served under `script-src 'self'`, never anything a run's port answers. A run's port only ever carries the
  viewer's WebSocket, which is data, so whatever answers on a run's port never runs script on the console's origin.
- The owner's time in a run's browser counts toward its cap and is held before it starts: a take-over, and an agent's ask,
  hold 15 minutes of session time at the provider's price (once per session, shared by a take-over and an ask on it),
  refused in the cap's words without room. A take-over that steady input keeps alive past 15 minutes is held again every
  15 minutes; with no room the browser goes back to the agent, in the cap's words.
- It binds 127.0.0.1 by default, and there refuses a request whose `Host` names something other than this machine
  (DNS rebinding): `localhost`, `127.0.0.1`, `[::1]`, the `AGENTRUN_PUBLIC_URL` name and each `--allow-host` name are
  served, on any port, so a tunnel (`ssh -L 8080:localhost:7340`) or a proxy in front works; any other name is `403`, a
  page in a browser and a JSON error for a script, each saying which names work. On another address (`--listen`, the
  container's `0.0.0.0`) it serves every `Host` name, and the token is its only lock.
  It sends no CORS headers, so a page on another origin cannot read an answer.
- Every route but `GET /capabilities` needs `Authorization: Bearer <the token>`, compared in constant time, or the
  browser's cookie under the rules of [the console](#the-console). The console's own files (its HTML, scripts, styles
  and fonts) hold no data; everything it shows comes through those routes. It loads one thing from the network: on
  Settings → Keys, each provider's icon, from Google's favicon service (`www.google.com/s2/favicons`, which redirects
  to `t0`-`t3.gstatic.com`). The request names the provider's public site (`chatgpt.com`) and carries no referrer,
  no cookie of this server's and nothing of yours; Google sees the browser's address and which providers the page
  lists. Offline, or with those hosts blocked, the page shows a key icon instead. The CSP's `img-src` allows those
  five hosts; everything else is this origin only.
- A run has no door of its own. The server and a run's runner meet in the store: a message, stop or approval is a
  command row the runner reads, so no port a run listens on takes a token.
- A run's tools run under the runner's environment (the `AGENT_MODEL` variables among it) without the server's token or
  any key: no `AGENTRUN_TOKEN`, no `AGENTRUN_TOKENS`, no `AGENTRUN_API_KEY`, no variable whose value is a token, and no variable named like a key
  (one of its `_`-separated segments, in any case, is `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `PASS`, `PAT`,
  `CREDENTIAL`, `CREDENTIALS` or `DSN`, or its last is `PWD` after another: `SERVICE_KEY`, `GITHUB_TOKEN_RO`, `DB_PASS`,
  `SENTRY_DSN`, `DB_PWD`; never `PWD` or `OLDPWD`), whether the launcher's list names it or not. The rule is
  `keyShaped` (`src/secret-cut.ts`), which an import's cut and a harness's log take too. The keys a
  run needs are read from the store at its claim, opened with the seal key, and are put on that run's environment alone.
  It gets none of the computer providers' account keys ([Sandbox](#sandbox)), not the Archil account key
  (`ARCHIL_API_KEY`), from which the claim mints the run's own mount credential, and not the Composio account key
  (`COMPOSIO_API_KEY` and `AGENTRUN_COMPOSIO_API_KEY`), which the runner sends only as a granted Composio server's MCP header. A run in a
  process of its own never gets the monid key (`MONID_API_KEY`) either: its runner holds it and makes each of the run's
  monid calls for it, only to an endpoint the run's revision pinned, booked on the run's ledger. A tool key reaches it only when its
  revision names a tool the key unlocks (`MONID_API_KEY` a monid tool in the runner's process, `BROWSERBASE_API_KEY` and `KERNEL_API_KEY` `browser`; a workflow's
  tools are those its model and call nodes name), and a model key only when its model needs it ([Models](#models)), read
  from the revision at each claim, a resume after a restart included.
- A variable named like a key that is not on the launcher's list (`capabilities.secrets.names`) is left out of every
  run's environment, but the launcher does not take it out of the server's: it stays in the server's own environment
  (`/proc/<pid>/environ`), which any process of the same user can read. Set only the keys the server needs where it
  starts.
- A credential a provider's SDK finds through a variable named like a key is not supported for runs: no run's
  environment holds the variable, and the SDK reads it from there alone. For Amazon Bedrock that is a web identity token
  file (`AWS_WEB_IDENTITY_TOKEN_FILE`) and a container role (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`,
  `AWS_CONTAINER_CREDENTIALS_FULL_URI`, `AWS_CONTAINER_AUTHORIZATION_TOKEN` or its `_FILE`); for Vertex,
  `GOOGLE_APPLICATION_CREDENTIALS`; for Anthropic's workload federation, `ANTHROPIC_IDENTITY_TOKEN_FILE`. Bedrock's access
  keys or bearer token (held, and handed to a run on Bedrock), an `AWS_PROFILE`, `GOOGLE_CLOUD_API_KEY` or the default
  application credentials file work. A credential file a provider reads by path (`AWS_PROFILE`'s `~/.aws` files, the
  default application credentials) is the host's: a run's process reads it for its model, and its file tools cannot.
- `TYPESAFE_API_KEY` is a decision key, given to a workflow run's decision providers and to a run's web tools Jev
  ranks alone, and never with a run's other secrets, so a pi run on a `typesafe/` model does not get it: it finds no key for that model, and
  the run fails.
- A run's file tools (`read`, `write`, `edit`) reach its own `work/`, and two places of its own beside it: `read` also
  reaches the run's `tmp/` (next to `work/`, where a command's spilled output would go), and a write may also land in a
  temporary directory the run's environment made for a tool (`createTempDir`). Every other path, a link inside `work/`
  included, is resolved and refused (`outside the workspace`), so a run reads neither the server's token,
  `store.sqlite`, another run's files (its `work/` or its `tmp/`) nor `/proc`, and writes nowhere else. This is the
  Workspace's confinement inside the run's process; in the image the operating system holds the same line (below).
- Each run is a process of its own, started by its runner at the claim. It is handed its own keys on a pipe (read and
  closed as it loads) and a channel to its runner, over which it reads and writes what its loop needs: its journal,
  under the runner's fence, and the store's rows of its own run and agent, each call checked against its claim (another
  run's journal or row, another agent's revision, and any call off the list are refused). What the seal key opens for
  the run, the runner opens and hands over; the seal key, the API token and the store's URL stay in the runner. A frame
  on the channel past 32 MiB, or one that is no message of it, fails the run. The runner keeps the claim and its end: at
  the end, or on a stop the run does not take in its grace, the run's process group is killed (in the image, every
  process of its uid).
- In the image, each run's process also runs as a user of its own: slot `s` of its runner is uid and gid `1001 + s`
  (256 slots), started through `agentrun-runas`, a helper installed root:node `0750` with the file capabilities
  `cap_chown`, `cap_setuid`, `cap_setgid` and `cap_setpcap`. The helper reaches only that range and refuses uid and gid 0; it sets
  the run's uid, gid and groups (its slot's group alone: not node's, not the Docker socket's group compose gives the
  server), empties every capability set, sets `no_new_privs` and keeps only the run's two descriptors open. So one run
  reads neither another live run's folder nor its process's memory, environment or descriptors, and none reads the data
  directory (`0711`: crossed to its own folders, never listed), the store's files (`0600`), the seal key or the
  server's memory. The server's user (node) is in one group, its own (1000), and in no slot's; no slot is in node's.
  Before a run starts, its folders and everything in them are given to its slot: the slot's uid, node's group, folders
  `2770` with the setgid bit (`agentrun-runas own <slot>`, keeping `cap_chown` alone and changing each entry through a
  descriptor it opened without following a link). The run reaches them as their owner and the server reads them through
  its one group; no other slot can enter them. A folder the run itself shuts (`chmod 700`, which drops the setgid bit,
  since node's group is not the run's) the server cannot read until the run ends. At the run's end every process of its
  uid is killed, one in a session of its own included, its files in `/tmp`, `/var/tmp`, `/dev/shm`, `/run/lock`
  (`/var/lock`) and `/dev/mqueue` are removed, and its folders and everything in them go back to node
  (`agentrun-runas own runner`), which the slot's next run cannot enter. A give-back that fails retires the slot, as a
  reap that does not hold does. Before and after each run or pane, the helper checks the System V shared memory,
  semaphore and message queue tables. A slot stays retired for this runner's lifetime if its uid owns or created a
  remaining object or the check fails. The helper leaves the objects alone. A restarted runner checks again before
  using the slot. Per-run users require the matching helper and readable tables under `/proc/sysvipc`. If the helper
  cannot read their headers at startup, the runner refuses to claim work.
  `GET /v2/capabilities` says `run_isolation: "uid"`, on a server with no runner of its own as its live runners say it
  of theirs. A runner shared by many customers: see the threat model,
  [docs/multi-tenant-runners.md](../../docs/multi-tenant-runners.md).
- The AgentRun image defaults to `AGENTRUN_RUN_USER=slot` even when the setting is empty. If the image is missing
  `agentrun-runas`, its runner refuses to claim runs. Restore the helper or reinstall the image.
- A platform that strips the image's file capabilities, or starts it with `no-new-privileges` (Docker's
  `security_opt: no-new-privileges:true`, Kubernetes' `allowPrivilegeEscalation: false`), leaves the helper unable to
  switch, or unable to start (a spawn `EPERM`): the runner then refuses to claim, saying so and naming the setting, and
  stays up claiming nothing, with no heartbeat (`runner --check` says it is not alive), until it is stopped, so the
  container keeps running. The server still serves its console and API (`GET /v2/health` reads the store and the disk,
  not a runner, and `GET /v2/capabilities` says `run_isolation: "process"`), and its runs wait queued until the setting
  is fixed and the server restarts. `AGENTRUN_RUN_USER=same` runs every run as
  the runner's own user instead, still each in a process of its own, said on the runner's log at its start. Runners in
  containers of their own on one `/data` volume each take slots from an `AGENTRUN_RUN_SLOT_FIRST` of their own
  (`deploy/compose.yaml`: 0 and 128). A runner told to hold more runs (`--loops`, `AGENTRUN_MAX_RUNS`) than the slots
  from its first to the last (255) refuses to start, in words; with no number told, it holds those slots. Each run's
  slot is also locked on the volume (`/data/run-slots`, util-linux `flock`) from before its run starts until after its
  reap, so runners whose ranges overlap never run two runs as one user: a slot another runner holds is skipped, and a
  run that finds every free slot held is handed back unstarted, said on the runner's log.
- A local install (`npx`, `node dist/cli.js`) has no helper: each run is a process of its own as the user who started
  the server, and `run_isolation` is `"process"`. Its runs, and a program one starts, can read what that user reads,
  another run's folder and the data directory included, as before; keep a local server to agents you trust as you trust
  that user.
- A host that starts the server as root could run each run's process as a user of its own with no file capability: a
  small spawner, kept as root, that starts the server as an unprivileged user and each run as its slot's uid. The image
  does not ship one: it never runs anything as root, so it needs the helper's capabilities or `AGENTRUN_RUN_USER=same`.
- No path offers a shell on this machine. On the runner `bash` is not bound: a definition that names it is not saved
  here (`422`), one saved before that check is not runnable (`409`), and a model that calls it anyway, as an agent or as
  a workflow's model node, is answered that the tool is not available and runs nothing. In a [sandbox](#sandbox) it runs
  in the run's box, which binds the run's `work/` alone, has no network, and holds no key or token.
- Files are served from a run's `work/` and an agent's home only. A path with an empty, `.` or `..` segment, a
  backslash or a NUL is `400 invalid_file_path`; a segment that starts with `.` (the run's skills under `.agents/`) is
  `403 system_file_forbidden`; a symlink on the way is `404` (a write or a delete in a home through one, `403`). Every
  answer is `nosniff`, and HTML carries a CSP with `sandbox` and `default-src 'none'`.
- The launcher hands the server every secret on its list that is set over one pipe, which holds 4,096 bytes for sure
  before the server reads it: each set secret costs its name, its value and two bytes. Past that it refuses to start,
  saying `the secrets come to N bytes, more than the 4096 a pipe is sure to hold`, and starts nothing. A long value adds up
  fast (an AWS session token is often over 1,000 bytes, an RSA `AGENT37_SSH_KEY` over 3,000): set only the keys the
  server needs where it starts, and save a long one in Settings instead.

### Known gaps

- The provider keys are checked against pi-ai when this package is tested, not derived when the server starts: the
  launcher's list and `PROVIDER_KEYS` match the pi-ai this package is tested with (its peer range is `*`, as Pi's
  package guidance asks). The drift test fails, naming the provider and the key, on a pi-ai that reads a key neither
  names. A pi-ai installed past that test that reads a key neither
  names would leave it in the server's environment and out of every run's, and a run on that provider would fail at
  its start for want of the key. `npx @parcha/agentrun` pins the pi-ai this package is tested with, so this is for a
  host that installs the server beside another pi-ai.
- The cut is by name alone. A variable named like no key whose value is one reaches a run's environment and is not cut
  from what an import or a harness's log keeps: a URL with a user and password in it (`DATABASE_URL`, `HTTPS_PROXY`),
  headers that carry a token (`OTEL_EXPORTER_OTLP_HEADERS`), or a held key's
  value under another name.
- The 4,096-byte pipe limit stays until the launcher writes the pipe from a background subshell that blocks until the
  server has read it.
- The browser's evidence is numbered from the highest number the run's `evidence/` holds when its browser first files
  there, through the run's Workspace, which has no exclusive create. One browser per run files there, so two never pick
  one number; two filing into one run's `evidence/` at the same moment could.

## Test

```sh
pnpm run build
pnpm --filter @parcha/agentrun-serve test
```

The tests start a real runner on the faux model, both kinds of run: no key, no network.
