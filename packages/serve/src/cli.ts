#!/usr/bin/env node
// agentrun-serve: the Agentrun v2 API on this machine, over the agent store in a data directory.
// First: the secrets the launcher hands over, read and its pipe closed before anything else runs (secrets.ts). It loads
// nothing but node:fs and node:os.
import { handedSecret, secret } from "./secrets.js";
import { holdOpenRouterData } from "./openrouter-data.js";
import { ON_DATA_WITH_SERVER } from "./template-eval-words.js";
// Then, before anything loads node:sqlite, the filter for its ExperimentalWarning (quiet-sqlite-warning.ts).
import "./quiet-sqlite-warning.js";
import { parseArgs } from "node:util";
import { spawn } from "node:child_process";
import { openerEnv } from "./helper-env.js";
import { accessSync, chmodSync, constants as fsConstants, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultData, removeOwnRecord, SERVER_FILE, writeDurableSync } from "./server-fs.js";
import { REPEAT_MS, stopOnce, stopOnSignals } from "./stop-signals.js";
import { resetPassword } from "./owner.js";
import { banner } from "./print.js";
import { errLine, flushLogRecords, LINES_FLUSH_MS, outLine } from "./line-out.js";
import { flushTraces } from "./otel/tracer.js";
import { crashExit, flushFaults, SENTRY_FLUSH_MS, sentryCheck, sentryOn } from "./sentry.js";
import { type ApiToken, parseTokens } from "./api-token.js";
import type { LearningMode } from "./learning.js";
import type { Serve, ServeOptions } from "./server.js";
import { API_ONLY_ENV, API_ONLY_MCP_ORIGINS_ENV, apiOnlyMcpOriginsFrom, DIAL_HANDOVER_ENV, EXISTING_COMPUTER_TOKENS_ENV, KEEP_UNSAVED_ENV, NO_COST_WORDS_ENV, OWNED_COMPUTERS_ENV, PHONE_CALLS_ENV, pageGuardFrom, resultGuardFrom, RUN_KEYS_ENV, RUN_TEAMS_ENV, RUN_WAKES_ENV, SHARE_HOST_ENV, SHARED_STORE_ENV, switchFrom, WEB_JEV_OFF_ENV, webResultGuardFrom, WORKSPACE_MCP_PUBLIC_HTTPS_ENV } from "./env-switch.js";
import { WORKSPACE_TOKENS_ENV, workspaceTokenIds } from "./workspace-scope.js";
import { harnessModulesOf, harnessRecipesOf } from "./harness-table.js";
import { hookOrigin, LAUNCH_HOOK_SECRET_ENV, LAUNCH_HOOK_URL_ENV, type LaunchHook, launchHookFrom } from "./trigger-launch-hook.js";
import { MESSAGE_CHECK_ENV, messageCheckFrom } from "./message-check.js";
import { EMAIL_HOOK_SECRET_ENV, EMAIL_HOOK_URL_ENV, emailHookFrom } from "./email-hook.js";
import { type EnvWebhook, shownUrl, WEBHOOK_SECRET_ENV, WEBHOOK_URL_ENV, webhookFromEnv } from "./webhooks.js";
import { surviveClosedPipes } from "./closed-pipes.js";
import { installEnvProxy } from "./env-proxy.js";
import { startTelemetry, type UsageEventName } from "./telemetry.js";
// The rest of the server (server.js, the runner, the harness adapters) loads after the port is bound (listen-first.ts):
// on a slow disk that load is most of a start. Nothing above loads more than a few files.
import { DEFAULT_HOST, DEFAULT_PORT, listenFirst, urlOf } from "./listen-first.js";
import { drainBoundMs, type HandoffSettings, handoffSettingsOf } from "./handoff.js";
import { shedSettingsOf } from "./load-shed.js";
import { RUNNER_USAGE_LINES } from "./runner/usage.js";

// A stdout or stderr its reader closed loses the lines written after, never the process (closed-pipes.ts): for every
// command, the server and the runner alike.
surviveClosedPipes();
// Every outbound call through the proxy HTTPS_PROXY or HTTP_PROXY names, NO_PROXY's hosts and loopback direct
// (env-proxy.ts): for every command, before anything calls out. Neither set, nothing changes.
installEnvProxy();
// Held before any command sends a request (openrouter-data.ts). A word AGENTRUN_OPENROUTER_DATA does not take stops the
// start, the server's included.
try {
	holdOpenRouterData(process.env, handedSecret);
} catch (error) {
	console.error(`agentrun-serve: ${(error as Error).message}`);
	process.exit(2);
}

const USAGE = `usage: agentrun-serve [--data DIR] [--listen ADDR] [--port N] [--open] [--faux MODULE] [--faux-browser MODULE] [--faux-jev MODULE] [--faux-parallel MODULE] [--faux-openrouter MODULE] [--faux-github] [--allow-host NAME ...] [--max-runs N] [--drain-timeout D] [--documents DIR] [--learning on|off] [--no-runner] [--share-host] [--harness-module MODULE ...] [--harness-recipe FILE ...] [--harness-sign-in]
       agentrun-serve reset-password [--data DIR]
       agentrun-serve secrets connect 1password [--data DIR]   (the service account token on stdin)
       agentrun-serve secrets disconnect 1password [--data DIR]
       agentrun-serve validate-template DIR
       agentrun-serve install-harness HARNESS [--data DIR]
       agentrun-serve install-harness --list
       agentrun-serve install-harness --recipe FILE [--data DIR]
       agentrun-serve sign-in-harness --recipe FILE [--data DIR]
       agentrun-serve sentry-check [--data DIR] [--message TEXT]
       agentrun-serve check-harness --recipe FILE [--model PROVIDER/MODEL] [--data DIR] [--report FILE] [--cap USD]
       agentrun-serve eval-template DIR [--case NAME ...] [--runs N] [--server URL | --on-data DIR] [--grader-model PROVIDER/MODEL] [--report FILE] [--faux MODULE]
       agentrun-serve import [--data DIR] [--from claude-code,codex,pi,opencode,copilot,cursor] [--dry-run] [--include-deleted] [--all] [--verbose] [--port N]
       agentrun-serve learning connect|status|disconnect|retry --project PATH --runtime codex|claude-code [--url URL] [--data DIR] [--no-sync]
${RUNNER_USAGE_LINES.map((line) => `       ${line}`).join("\n")}
       agentrun-serve store-schema [--data DIR]
       agentrun-serve store-schema --build
       agentrun-serve migrate [--plan] [--json] [--data DIR]
       agentrun-serve scrub RUN [--data DIR] [--json]
       agentrun-serve recensus RUN [--data DIR] [--values FILE] [--timeout-ms N]
       agentrun-serve end-computers --made-since TIME [--even-unsaved] [--agents-own] [--data DIR]
       agentrun-serve workspace-backfill FILE [--data DIR] [--apply]
       agentrun-serve native discover|connect --project PATH [--runtime claude-code|codex] [--agent NAME|--profile NAME] [--url URL] [--data DIR] [--no-sync]

  --data DIR        the agent store and its runs (default ~/.local/share/agentrun/agents); the token is DIR/.token, mode 0600
  --listen ADDR     the address to listen on (default 127.0.0.1); on any other, every Host name is served and the token
                    is the only lock, so put TLS in front of it
  --port N          the port (default: the first free one from ${DEFAULT_PORT}; 0 is any free port)
  --open            open the console in this machine's browser once the server listens (not in CI, nor on Linux with no
                    display)
  --faux MODULE     answer every model request from MODULE's default export: no key, no network
  --faux-browser MODULE
                    with --faux only: the browser tool's provider and driver from MODULE's default export (a fake
                    browser, no vendor, no key), for the console's real-browser tests
  --faux-jev MODULE with --faux only: the fetch Jev sends through, from MODULE's default export (a fake TypeSafe API),
                    for a workflow's judge, pick, sift, route and ask nodes and a saved TypeSafe key's check, so none
                    reaches the network. The nodes still need TYPESAFE_API_KEY set; it goes to the fake alone
  --faux-parallel MODULE
                    with --faux only: the fetch Parallel's decisions and web tools send through, from MODULE's default
                    export (a fake Parallel API), so none reaches Parallel. Its key (PARALLEL_API_KEY) goes to the fake alone
  --faux-openrouter MODULE
                    with --faux only: the fetch OpenRouter's decision models send through, from MODULE's default export,
                    so none reaches OpenRouter, its catalog read and an apply's price check included. MODULE is a file
                    path; for the packaged fake, a file holding
                    export { default } from "@parcha/agentrun-decisions/testing/faux-system-one";
                    Its key (OPENROUTER_API_KEY) goes to the fake alone
  --faux-github     with --faux only: a fake GitHub App, connected at the start and answered in this process, so
                    GitHub triggers run with nothing sent to GitHub; its webhook secret is in DIR/faux-github.json.
                    On a scratch data directory: refused where another GitHub App is connected
  --allow-host NAME another Host name to accept (repeatable)
  --max-runs N      the most runs the runner beside the server holds at once, the rest waiting queued (default
                    AGENTRUN_MAX_RUNS, else as many pi runs as this host's memory holds); the capabilities'
                    max_concurrent_runs says the same
  --documents DIR   a read-only directory of documents a workflow's pdf_pages calls read by file name (default
                    AGENTRUN_SERVE_DOCUMENTS)
  --drain-timeout D how long the runner beside the server lets each busy run finish its turn when the server stops
                    (default 30s; the image's is 6s, inside Docker's 10 s grace); a run still busy then is stopped and
                    resumes at the next start
  --learning on|off whether runs learn (default on, or AGENTRUN_SERVE_LEARNING): on, a run of an agent whose definition
                    says learning: true starts from what that agent learned and adds to it; off, no run does
  --harness-module MODULE
                    a harness module to add harnesses from (repeatable; default AGENTRUN_SERVE_HARNESS_MODULES, comma-
                    separated): a path, or a package installed with npm install --prefix DIR/harnesses PACKAGE, whose
                    entries(builtins) export adds harnesses of its own to this server and its runner. It never replaces
                    a built-in harness (pi, claude-agent, codex, opencode); one that does, or is missing, refuses the start
  --harness-recipe FILE
                    a harness recipe to add a harness from (repeatable; default AGENTRUN_SERVE_HARNESS_RECIPES, comma-
                    separated), installed into DIR with agentrun harness install --recipe FILE. Its harness runs once a
                    harness-check of it passed on DIR, through this server's model proxy (a plan-billed one's keys are
                    not saved on a server yet); a recipe the loader refuses, or whose id another harness has, refuses
                    the start. FILE may be the name of a recipe AgentRun ships (antigravity), unless a file of that
                    name is in this directory (./NAME names the file)
  --harness-sign-in run a person's runs of a plan-billed recipe with a sign-in on your own sign-in (agentrun harness
                    sign-in), never a schedule's or a trigger's. One owner's own machine alone: the start is refused
                    unless the server listens on loopback with no public address, keeps its store in DIR (no
                    AGENTRUN_STORE_URL), runs its runs beside it as its own user, and takes one API token
  --share-host      serve shares alone, under /r/ (as AGENTRUN_SHARE_HOST=1): a share's page at /r/<id>, its bundle at
                    /r/<id>/bundle.json, the API at /r/v2/shares (a token's upload, re-scrubbed and refused on any
                    value the scrubber finds; its list; its delete; 100 shares a token) and /r/v2/health. Every other
                    address is a 404; no runner, model key or computer runs, and there is no console or owner. Its share
                    URLs are on AGENTRUN_PUBLIC_URL, which a start on an address other than loopback needs
  --no-runner       run the server alone, with no runner beside it (default: one runner beside the server); start one or
                    more \`agentrun-serve runner --data DIR\` processes on the same data directory to claim and run runs;
                    each holds at most --loops N runs (default AGENTRUN_MAX_RUNS, else as many pi runs as its host's
                    memory holds; the rest wait queued) and on SIGTERM lets each busy run finish its turn for up to
                    --drain-timeout D (default AGENTRUN_DRAIN_TIMEOUT, else 6s), then hands the rest back to resume.
                    A paired computer (Settings → Computers → Pair a computer) dials the server's process, so only the
                    runner beside it can use one: separate runners refuse a run whose agent names one. OpenCode
                    (harness opencode) is off on such a server and on separate runners, as it is on a server that
                    serves others (API-only, a public URL, or a listener past loopback)

\`agentrun-serve end-computers\` ends the computers this server made, with the server's own store and keys (run it as
the server is started, its runners stopped). It is for a server that is being taken down for good, not for use beside a
server that goes on. It does nothing unless AGENTRUN_END_OWN_COMPUTERS=1. --made-since TIME (with its zone, such as
2026-01-31T09:30:00Z) is required: a computer made before it, or whose making can't be read, is left. So is one whose
labels don't name this store's server id. The computer of a copied folder whose run is still open or unknown to the
store, or whose last save failed, is counted and left: --even-unsaved ends it too, its unsaved files lost. An agent's own
computer is counted and left: --agents-own ends it too, what is on its disk lost. It saves nothing. Exit 1 when refused
or when anything failed.

Without --faux, a revision's model ("provider/model-id", or AGENT_MODEL when it names none; a workflow node's tier maps
to AGENT_MODEL_FAST or AGENT_MODEL_STRONG, each falling back to AGENT_MODEL; a codex agent's to AGENT_MODEL_CODEX and a pi
agent's to AGENT_MODEL_PI, when set) is served by pi-ai's providers with their
keys from the environment, or, with AGENT_MODEL_BASE_URL, by that one OpenAI Responses gateway (AGENT_MODEL_API_KEY when
it needs a key). AGENTRUN_TOKEN, when set, is the token in place of DIR/.token's (a DIR/.token from an earlier start is removed), and is never printed; DIR/.token's is
printed only by the start that made it. AGENTRUN_TOKENS, when set, holds more tokens as id:secret entries separated by
commas or whitespace (each secret 32 characters or more): every one opens what the token opens, AGENTRUN_TOKEN's id is
"default", and the request lines name the id of the token used, never a secret. Set alone, it takes DIR/.token's place.
AGENTRUN_PUBLIC_URL, when set, is the address people open (a container's
published port, or a proxy's URL), and the link printed uses it; with none, Render's RENDER_EXTERNAL_URL is.
AGENTRUN_FREE_MODEL_REQUESTS (default 60) is the most requests on free models ($0 in the catalog) a run makes, capped
or not (ChatGPT-plan requests don't count): the next is not sent and the run fails, spend_cap_reached with limit requests. stdout gets one line per request, per run start and
end, and per refused credential; AGENTRUN_LOG=quiet leaves out the request lines. AGENTRUN_LOG=debug keeps them and
also writes into a run's log one line per call an ACP agent announces, on a recipe that declares announces: its
toolCallId, kind and the tool name the recipe's field holds when it names an AgentRun tool ("native" for
any other call), never its input.

AGENTRUN_TELEMETRY=0 (or DO_NOT_TRACK=1) turns off the anonymous usage counts (docs/telemetry.md): a random id, the
version, the platform and how many runs as a range, never prompts, files or keys. Off in CI, under a test runner and under --faux too;
AGENTRUN_TELEMETRY=debug prints each event on stderr and sends none.

AGENTRUN_MARKETPLACE=off stops the console listing marketplace.agentrun.ai's templates beside this server's own (the list
is read only when a page asks for it, kept 5 minutes); an https address reads that site's list instead. Under --faux it
is off unless set to an address.

AGENTRUN_API_ONLY=1 serves the run API alone, for a server behind its caller's backend (the routes in api-only.ts; every
other address is a 404, and there are no accounts). AGENTRUN_API_ONLY_MCP_ORIGINS: the MCP origins the token may save a
per_run MCP server at (README, API only). AGENTRUN_API_ONLY_WORKSPACE_MCP_PUBLIC_HTTPS=1: a workspace's token saves a
per_run MCP server at any public https origin too (README, API only). AGENTRUN_WORKSPACE_TOKENS: the ids of the AGENTRUN_TOKENS tokens whose every
request carries the AgentRun-Workspace header, which keeps each of the backend's workspaces to its own agents, runs,
templates and files (README, API only).

AGENTRUN_LAUNCH_HOOK_URL with AGENTRUN_LAUNCH_HOOK_SECRET (a whsec_ secret): each trigger firing that would start a run
is POSTed to that URL, signed as Standard Webhooks, and the host starts the run through the API; this server starts
none for it. A 2xx answer marks the firing sent; any other, or none in 10 s, skipped. Set both, or neither.

AGENTRUN_EXISTING_COMPUTER_TOKENS, with the launch hook: the ids of the AGENTRUN_TOKENS tokens that may start a run on a
sandbox that exists already (a run create's computer), which this server opens with its own key at the sandbox's provider
(README, A run on a computer that exists already). Unset: no caller may.

AGENTRUN_MESSAGE_CHECK=1, with the launch hook: each turn a Codex client sends, and each message a console key or session
sends, is first put to the launch hook's host (kind message_check), and one it refuses or does not answer is not
written. A message a server token sends is never put to it. An operator's switch for deploy order: set it once the host
answers message_check. Unset or 0: off.

AGENTRUN_EMAIL_HOOK_URL with AGENTRUN_EMAIL_HOOK_SECRET (a whsec_ secret): each email_send call of a run is POSTed to
that URL, signed as Standard Webhooks, and the host sends it from its own sender to the recipients it allows; a send it
refuses or can't take ends the run failed. The tools that read a mailbox are not offered. Set both, or neither.

AGENTRUN_WEBHOOK_URL with AGENTRUN_WEBHOOK_SECRET (a whsec_ secret you make): the outbound webhook is that URL, each
message signed with that secret, in place of the one /v2/settings/webhook sets; its PUT, rotation and removal are
refused, so neither the token nor the console changes it. Set both, or neither.

The page is for one person, who signs in with a password (AGENTRUN_ACCOUNTS=0 turns this off; the token works for
scripts and the CLI either way). With no AGENTRUN_PUBLIC_URL, listening on loopback, the first visit to the page sets the
password; with it, or on any other address, the setup link this server prints carries a code. Sign-in tries are limited
per address (an IPv6 one by its /64) and wrong passwords per server; past the limit a try waits, a minute at most.
Behind a proxy, set AGENTRUN_TRUSTED_PROXIES to its addresses or ranges (comma-separated; or loopback, linklocal,
uniquelocal) so each visitor counts by the address its X-Forwarded-For names; unset, that header is never read. Forgot the password: \`agentrun-serve reset-password --data DIR\` where the
data directory is (inside the container) clears it and signs every browser out, and the next visit sets a new one.
An MCP server on loopback (a 127.0.0.1 or localhost address) is refused unless AGENTRUN_MCP_ALLOW_LOOPBACK=1 is set at the
start: set it only on a machine you alone use, since loopback is this machine's other services too. A runner in its own
process reaches one only with the variable set in its own environment, on its own loopback (its own machine or
container), never at a server's own port (${DEFAULT_PORT}, or where the server says it listens).

\`agentrun-serve import\` reads the Claude Code, Codex, pi, OpenCode, Copilot CLI and Cursor CLI sessions in your own
home (~/.claude/projects, ~/.codex/sessions, ~/.pi/agent/sessions, ~/.local/share/opencode, ~/.copilot/session-state,
~/.cursor/chats) into the data directory, once: each project directory an agent, with its CLAUDE.md or AGENTS.md and
its skill folders, and each session a run you can read but not continue. Nothing leaves this machine; the values of
key-shaped environment variables are cut out of what is written. --dry-run lists what it would import; run again, it
imports only what it has not. Sessions written in the last 10 minutes wait for the next import. What is left out is
counted by why; --verbose lists each file. --include-deleted keeps projects whose directory is gone (a deleted
worktree's); --all keeps those and temporary ones too. Each run keeps what its session used (tokens, requests, tools,
time at work), priced at the catalog's list prices when its source did not price it; Cursor keeps no tokens on the
machine, so a Cursor run's are unknown. Both end with a summary of every session found, those imported before
included, and the address to open the console at (--port as the server takes it).

\`agentrun-serve store-schema\` prints, as one line of JSON, the store's schema version and runner floor (the oldest version
a runner's build must know to run on it) beside the version this build knows, and what this build's server and runner do
on it: for a deploy's check before it starts a build. On Postgres a build older than the store opens it while the
store's runner floor is at most this build's version (a rollback across additive migrations). It reads and changes
nothing (no lock, no migration). The store is the server's: AGENTRUN_STORE_URL's Postgres, else SQLite in --data. Exit 0
once read, 1 when the store could not be read, 2 for bad arguments. --build reads no store and prints only the versions
this build knows. A running server says the same in GET /v2/capabilities (store_schema).

\`agentrun-serve migrate\` applies the Postgres store's pending migrations (AGENTRUN_STORE_URL, in AGENTRUN_STORE_SCHEMA) as
a deploy step of its own, before the server of this build starts: in one transaction under the migration lock, each
applied file's text checked against this build's and each pending file's check run first, then it validates the checks a
migration added NOT VALID. A server started with AGENTRUN_MIGRATE=off applies none itself, and refuses a store behind its
build, naming the pending files. --plan runs the checks in one read-only snapshot. It lists pending files and, when
the plan passes, their SQL. Stop the previous release before applying any pending files it names through 0044.
--json prints a single plan or result for automation (deploy/README.md). Exit 0 on a clean plan or completed apply,
1 on a refusal, a check that could not run or a database error, 2 for bad arguments or SQLite. After commit, incomplete
validation warns in text mode (exit 0) and exits 3 with --json. Run migrate again even with no pending files to retry.

\`agentrun-serve recensus RUN\` counts the files of run RUN again when its end wrote "unscanned" (its census came too late
or failed, and the runner's one retry did too), so its files read again with ?cut=run, in a share and in an export. Its end
erased what the run was handed, so hand it again as JSON on stdin or in --values FILE, by the run's start's and messages'
names: {"model_key": ..., "keys": {...}, "mcp_auth": {...}, "values": [...]} (values: any other value it was handed),
never on the command line. They are used in this process alone, never written, and a count is made only when they hold
every value the end recorded (by keyed MAC, never the value). A run that ended "unscanned" before this build kept no
such record and can't be counted again. The server may be running; the census is written only while the run's launch
still holds the marker it counted over and no sealed secrets. Prints one line (event=recensus run ms files bytes capped).
Exit 0 once written, 1 when refused (in words) or the count failed (default --timeout-ms 60000), 2 for bad arguments or
a run the store does not hold.

\`agentrun-serve scrub RUN\` counts what a share of run RUN would cut, read from the data directory's store: an imported
session or a run this server ran, the server stopped or running. It reads the text a share would carry (the run's title,
result, error and review, its Timeline as served, a workflow's graph, its agent's name), each cut as the server serves it,
and counts the scrubber's cuts in it by rule and by kind, then says how many cuts a share would make and how many of them
you could restore. It prints counts only, never a value or any piece of one; --json prints the same as JSON. It writes
nothing. Exit 0 once counted, 1 when the run is withheld (its held values can't be read here: nothing is counted), 2 for
bad arguments or a run the store does not hold.

\`agentrun-serve workspace-backfill FILE\` puts agents made before an API-only server's backend sent the AgentRun-Workspace
header in a workspace: FILE is JSON, {"<agent id>": "<workspace>"}. An agent with none is set; one in another workspace is
refused and kept as it is; one the server owns (the shared agent behind its own starts) is never written, and is named
when a workspace already holds it. It
writes nothing without --apply, and prints what it would do. The store is the server's (AGENTRUN_STORE_URL's Postgres,
else SQLite in --data), the server running or not; on SQLite it adds the workspace columns first when no server of this
build has opened the store yet. Exit 0 when every agent is set or already there, 1 when any is refused, missing or
skipped, 2 for bad arguments, a file that is not that JSON, or a store behind this build (on
Postgres, below migration 0037), which it never migrates: start a server of this build once.

\`agentrun-serve eval-template DIR\` runs a template package's eval cases (all, or each --case) as real runs of its agent
and grades each run with the case's graders (templates/README.md, "Running the evals"). By default on a server of its
own in this process, over a temp data directory removed at the end, so it never touches your server; --server URL runs
them on that server instead, its token in AGENTRUN_API_KEY, and archives the agents it made. --on-data DIR runs its own
server on DIR, a stopped server's data folder, so the runs use what that server keeps (its ChatGPT sign-in) and a case's
fakes (its clock, its mailbox) still bind; it archives the agents it made there and leaves the folder and its settings,
and is refused while another server holds DIR, when DIR has enabled triggers or runs not ended, or for an email case
when DIR's server keeps an email account. --runs N runs each case N
times in place of its own count; --grader-model is the llm graders' model (default: the server's); --faux answers every
model request from MODULE, as the server's --faux does. Progress goes to stderr, a summary to stdout, the whole report
as JSON to --report FILE. Exit 0 when every case passed, 1 when one failed, 2 when the flags, the package or a case are
wrong and nothing ran. Real runs cost money: each case's prompt.md caps each of its runs (max_cost_usd).`;

// A command's --help (or -h), before the command reads anything else it was given: its own lines of USAGE and the
// paragraph that says what it does, where there is one, on stdout, exit 0. No store is opened and nothing is written,
// so `reset-password --help` clears no password and `install-harness goose --help` downloads nothing. A command USAGE
// has no line for (remote-bridge) has no --help of its own.
const command = process.argv[2];
const commandArgs = process.argv.slice(3);
/** The command's own lines of USAGE, the first "usage:" and the rest under it; empty when USAGE has none for it. */
const commandUsage = USAGE.split("\n")
  .filter((line) => line.trimStart().replace(/^usage: /, "").startsWith(`agentrun-serve ${command} `))
  .map((line, i) => `${i === 0 ? "usage:" : "      "} ${line.trimStart()}`)
  .join("\n");
const optionsEnd = commandArgs.indexOf("--");
if (commandUsage && (optionsEnd === -1 ? commandArgs : commandArgs.slice(0, optionsEnd)).some((arg) => arg === "--help" || arg === "-h")) {
  const about = USAGE.split("\n\n").find((block) => block.startsWith(`\`agentrun-serve ${command}`));
  console.log([commandUsage, ...(about ? [about] : []), "agentrun-serve --help says what the server's own flags and variables do."].join("\n\n"));
  process.exit(0);
}

if (process.argv[2] === "remote-bridge") {
  const { runRemoteWorkerBridge } = await import("./native/remote-worker-bridge.js");
  await runRemoteWorkerBridge();
  process.exit(0);
}

if (process.argv[2] === "learning") {
  const { learningMain } = await import("./cli-learning/cli.js");
  process.exit(await learningMain(process.argv.slice(3)));
}

if (process.argv[2] === "native") {
  const { nativeMain } = await import("./native/cli.js");
  process.exit(await nativeMain(process.argv.slice(3), commandUsage));
}

// The operator connects a secret store on the server's host (onepassword/connect-command.ts): the token on stdin, saved
// as the console saves it. 0 done, 1 refused, 2 a wrong command line.
if (process.argv[2] === "secrets") {
  const { secretsMain } = await import("./onepassword/connect-command.js");
  process.exit(await secretsMain(process.argv.slice(3), defaultData, { stdin: process.stdin, out: (line) => console.log(line), err: (line) => console.error(line), env: process.env }));
}

if (process.argv[2] === "reset-password") {
  let dir: string | undefined;
  try {
    dir = parseArgs({ args: process.argv.slice(3), options: { data: { type: "string" } } }).values.data;
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    process.exit(2);
  }
  const target = dir ?? defaultData();
  resetPassword(target);
  console.log(`The password is cleared and every browser is signed out (${target}). The next visit to the page sets a new one.`);
  process.exit(0);
}

// A harness its owner installs (harness-goose.ts: Goose; harness-cursor.ts: Cursor), never a run: its pinned archive
// downloaded, checked and unpacked into DIR/harnesses/<name> (harness-archive.ts). 0 once it is there (now or already), 1
// when the install failed (its code and the command to try again), 2 for a name it does not install. No provider key is
// read, Cursor's included.
if (process.argv[2] === "install-harness") {
  const usage = (message: string): never => (console.error(`agentrun-serve install-harness: ${message}\n\n${USAGE}`), process.exit(2));
  const read = () => {
    try {
      return parseArgs({ args: process.argv.slice(3), options: { data: { type: "string" }, recipe: { type: "string" }, list: { type: "boolean" } }, allowPositionals: true });
    } catch (error) {
      return usage((error as Error).message);
    }
  };
  const { values, positionals } = read();
  if (values.recipe !== undefined && positionals.length) usage("it takes a harness's name or --recipe FILE, not both.");
  const { acpPackage: shipping } = await import("./acp-package.js");
  // The harnesses it installs by name, and the one list of them: the owner-installed harnesses (harness-owned.ts), each
  // one's id, label, install and what its install checks, then the recipes the ACP package ships. `--list` prints their
  // names, one a line, so the agentrun command names what its own server installs and keeps no list of its own.
  const installers = await Promise.all([import("./harness-goose.js").then((m) => m.GOOSE), import("./harness-cursor.js").then((m) => m.CURSOR), import("./harness-agy.js").then((m) => m.AGY), import("./harness-muse.js").then((m) => m.MUSE), import("./harness-grok.js").then((m) => m.GROK)]);
  const installable = [...installers.map((each) => each.id), ...(shipping()?.BUNDLED_RECIPES ?? [])];
  if (values.list) {
    if (values.recipe !== undefined || positionals.length) usage("--list takes nothing else.");
    console.log(installable.join("\n"));
    process.exit(0);
  }
  // A recipe AgentRun ships (the ACP package's: Google Antigravity's), by its name, is installed as its file is.
  const shipped = positionals.length === 1 ? shipping()?.bundledRecipePath?.(positionals[0]!) : undefined;
  // A recipe's harness (harness-recipe.ts): the recipe loaded under its five rules first, so a refused one downloads
  // nothing; then its release for this platform, as the Goose install does it. Which recipe resolved is said first.
  if (values.recipe !== undefined || shipped) {
    const [{ ArchiveInstallFailed }, { installRecipe, loadRecipe, recipeCheckLine, RecipeRefused, recipeSaid }] = await Promise.all([import("./harness-archive.js"), import("./harness-recipe.js")]);
    const data = resolve(values.data ?? defaultData());
    try {
      // A shipped recipe by the name given, never by its path: a file of that name in the directory refuses it (resolveRecipe).
      const { recipe, file, bundled } = loadRecipe(shipped ? positionals[0]! : values.recipe!);
      console.error(recipeSaid(recipe.label, file, bundled));
      const said = { downloaded: "the archive is downloaded and its sha256 matches the recipe", unpacked: "unpacked", verified: "its files are checked" } as const;
      const { version, installed, binary, pinnedBy } = await installRecipe(recipe, file, data, { onStep: (step) => console.error(`${recipe.label}: ${said[step]}`) });
      const held = { recipe: "the recipe's tree pin", "first-seen": "the tree an earlier install recorded", recorded: "their tree recorded now, as the first one; a later binary or file beside it that differs is refused" }[pinnedBy];
      console.log(installed === "already"
        ? `${recipe.label} ${version} is installed in ${dirname(binary)} (already: the pinned files are there, so nothing was downloaded; held to ${held}).`
        : `${recipe.label} ${version} is installed in ${dirname(binary)} (now; the binary and every file beside it held to ${held}). Check it with: ${recipeCheckLine(file, data)}${recipe.model.billing === "proxy" ? " --model PROVIDER/MODEL" : ""}`);
      process.exit(0);
    } catch (error) {
      if (!(error instanceof ArchiveInstallFailed) && !(error instanceof RecipeRefused)) throw error;
      console.error(error.message);
      process.exit(1);
    }
  }
  const names = installable.join(" or ");
  if (positionals.length !== 1) usage(`it takes one harness: ${names}.`);
  const chosen = installers.find((each) => each.id === positionals[0]);
  if (!chosen) usage(`it installs ${names}, not ${positionals[0]}: claude-agent and codex install on first use, and pi and opencode come with AgentRun.`);
  const { label, install, verified } = chosen!;
  const [{ ArchiveInstallFailed }, { acpPackage, ACP_PACKAGE }] = await Promise.all([import("./harness-archive.js"), import("./acp-package.js")]);
  if (!acpPackage()) {
    console.error(`${label}'s adapter (${ACP_PACKAGE}) is not installed beside this server, so it has no pinned release to install.`);
    process.exit(1);
  }
  const data = resolve(values.data ?? defaultData());
  try {
    const said = { downloaded: "the archive is downloaded and its sha256 matches the pin", unpacked: "unpacked", verified } as const;
    const { version, installed, binary } = await install(data, { onStep: (step) => console.error(`${label}: ${said[step]}`) });
    console.log(installed === "already"
      ? `${label} ${version} is installed in ${dirname(binary)} (already: the pinned release is there, so nothing was downloaded).`
      : `${label} ${version} is installed in ${dirname(binary)} (now). Restart AgentRun to pick it up.`);
    process.exit(0);
  } catch (error) {
    if (!(error instanceof ArchiveInstallFailed)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}

// The owner's own sign-in to a recipe's agent, by the agent itself on this terminal (harness-sign-in.ts): the agent prints
// the address and reads the code, this terminal its stdin, stdout and stderr. 0 once the agent's sign-in exits 0, 1 when
// it did not sign in (its code), 2 for usage. No key is read. `agentrun harness sign-in` runs it.
if (process.argv[2] === "sign-in-harness") {
  const usage = (message: string): never => (console.error(`agentrun-serve sign-in-harness: ${message}\n\n${USAGE}`), process.exit(2));
  const read = () => {
    try {
      return parseArgs({ args: process.argv.slice(3), options: { recipe: { type: "string" }, data: { type: "string" } } });
    } catch (error) {
      return usage((error as Error).message);
    }
  };
  const { values } = read();
  if (!values.recipe) usage("--recipe FILE names the recipe whose agent signs in.");
  const { signInHarness } = await import("./harness-sign-in.js");
  const data = resolve(values.data ?? defaultData());
  const done = await signInHarness({ recipe: values.recipe!, data, env: process.env, say: (line) => console.error(line) });
  if (!done.ok) {
    console.error(done.message);
    process.exit(1);
  }
  console.log(`Signed in: the agent keeps its sign-in in ${done.home}, and a server you start with --harness-sign-in on this machine runs your own runs on it. AgentRun never reads it.`);
  process.exit(0);
}

// A recipe's agent run for real and judged (harness-check.ts): its report written as JSON, its stages and the three facts
// (resume, tool_gate, billing) printed. 0 when every stage passed, 1 when the recipe was refused, its binary is not the
// installed and pinned one, or a stage failed, 2 for usage. It spends: four short turns on --model, under --cap.
// `agentrun harness-check` runs it; its own word is check-harness, as install-harness is `agentrun harness install`'s.
// SENTRY_DSN checked the way a fault goes (sentry.ts sentryCheck): one test issue, where=check, from this environment.
// 0 once Sentry took it, 1 when Sentry refused it or did not answer within 2 s, 2 when SENTRY_DSN names no DSN.
if (process.argv[2] === "sentry-check") {
  const usage = (message: string): never => (console.error(`agentrun-serve sentry-check: ${message}\n\n${USAGE}`), process.exit(2));
  const read = () => {
    try {
      // Accept the common --data option passed by packages/agentrun/lib/start.mjs. The check reads the environment alone.
      return parseArgs({ args: process.argv.slice(3), options: { message: { type: "string" }, data: { type: "string" } } });
    } catch (error) {
      return usage((error as Error).message);
    }
  };
  const { values } = read();
  const { code, line } = await sentryCheck(values.message ?? "agentrun-serve sentry-check: a test issue, sent on purpose");
  if (code === 0) console.log(line);
  else console.error(line);
  process.exit(code);
}

if (process.argv[2] === "check-harness") {
  const usage = (message: string): never => (console.error(`agentrun-serve check-harness: ${message}\n\n${USAGE}`), process.exit(2));
  const read = () => {
    try {
      return parseArgs({ args: process.argv.slice(3), options: { recipe: { type: "string" }, data: { type: "string" }, model: { type: "string" }, report: { type: "string" }, cap: { type: "string" } } });
    } catch (error) {
      return usage((error as Error).message);
    }
  };
  const { values } = read();
  if (!values.recipe) usage("--recipe FILE names the recipe to check.");
  const cap = values.cap === undefined ? undefined : Number(values.cap);
  if (cap !== undefined && !(Number.isFinite(cap) && cap > 0 && cap <= 5)) usage("--cap is the most the check may spend, in USD, above 0 and at most 5.");
  const [{ harnessCheck, printedFacts, writeReport }, { withSecrets }] = await Promise.all([import("./harness-check.js"), import("./secrets.js")]);
  const data = resolve(values.data ?? defaultData());
  const report = await harnessCheck({ recipe: values.recipe!, data, env: withSecrets(process.env), ...(values.model ? { model: values.model } : {}), ...(cap !== undefined ? { capUsd: cap } : {}), say: (line) => console.error(line) });
  const file = resolve(values.report ?? `harness-check-${"id" in report.recipe ? report.recipe.id : "recipe"}.json`);
  await writeReport(file, report);
  for (const line of printedFacts(report)) console.log(line);
  console.log(`report: ${file}`);
  process.exit(report.ok ? 0 : 1);
}

// A template package folder checked by the one validator the server runs on the packages it ships (templates.ts): what
// it holds as one JSON line and 0, or each problem and 1. Nothing in the package runs.
if (process.argv[2] === "validate-template") {
  const { checkWorkflowPackage, PackageError, readPackage } = await import("./templates.js");
  const { harnessModulesEnv, harnessRecipesEnv, tableIds } = await import("./harness-table.js");
  const { values, positionals } = parseArgs({ args: process.argv.slice(3), options: { data: { type: "string" } }, allowPositionals: true });
  if (positionals.length !== 1) {
    console.error(`agentrun-serve validate-template takes one folder.\n\n${USAGE}`);
    process.exit(2);
  }
  try {
    const dir = resolve(positionals[0]!);
    const data = resolve(values.data ?? defaultData());
    const harnesses = tableIds({ ...process.env, ...harnessModulesEnv(harnessModulesOf(undefined, process.env), data), ...harnessRecipesEnv(harnessRecipesOf(undefined, process.env), data) });
    const { name, version, skills, evals, workflowFile } = await checkWorkflowPackage(readPackage(dir, { harnesses }), dir);
    console.log(JSON.stringify({ valid: true, name, version, skills: Object.keys(skills).filter((path) => /^[^/]+\/SKILL\.md$/.test(path)).map((path) => path.split("/")[0]), evals, ...(workflowFile ? { workflow: workflowFile } : {}) }));
    process.exit(0);
  } catch (error) {
    if (!(error instanceof PackageError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}

// A template package's evals run and graded (template-eval.ts): on a server in this process over a temp data directory,
// or with --server on one already running, its token from AGENTRUN_API_KEY (the launcher hands it over its pipe, never
// in the environment or the arguments). Progress on stderr, the summary on stdout, the whole report as JSON to --report.
// 0: every case passed; 1: one failed; 2: the flags, the package or a case is wrong, and nothing ran. --data is taken and
// ignored, as validate-template's is: the npx launcher hands every server command one, and an eval's store is a temp one.
class EvalTemplateUsage extends Error {}

async function evalTemplateCommand(): Promise<number> {
  const usage = (message: string): never => {
    throw new EvalTemplateUsage(`agentrun-serve eval-template: ${message}\n\n${USAGE}`);
  };
  const read = () => {
    try {
      return parseArgs({ args: process.argv.slice(3), allowPositionals: true, options: { case: { type: "string", multiple: true, default: [] }, runs: { type: "string" }, server: { type: "string" }, "grader-model": { type: "string" }, report: { type: "string" }, faux: { type: "string" }, data: { type: "string" }, "on-data": { type: "string" } } });
    } catch (error) {
      return usage((error as Error).message);
    }
  };
  const { values: given, positionals } = read();
  if (positionals.length !== 1) usage("it takes one package folder.");
  if (given.runs !== undefined && !/^[1-9]\d{0,2}$/.test(given.runs)) usage("--runs takes a whole number from 1 to 999.");
  if (given.server !== undefined && !(URL.canParse(given.server) && /^https?:$/.test(new URL(given.server).protocol))) usage("--server takes the server's http(s) address.");
  if (given.server !== undefined && given.faux !== undefined) usage("--faux is the model of the server it starts itself, and --server names another server.");
  if (given.server !== undefined && given["on-data"] !== undefined) usage(`${ON_DATA_WITH_SERVER}.`);
  if (given["on-data"] === "") usage("--on-data takes a server's data folder.");
  const token = given.server === undefined ? undefined : secret("AGENTRUN_API_KEY") || secret("AGENTRUN_TOKEN");
  if (given.server !== undefined && !token) usage("--server needs that server's token in AGENTRUN_API_KEY.");
  // The report is written after every case ran, so where it goes is checked now, before anything runs or is paid for.
  if (given.report !== undefined) {
    const folder = dirname(resolve(given.report));
    const writable = (() => {
      try {
        accessSync(folder, fsConstants.W_OK);
        const existing = statSync(resolve(given.report), { throwIfNoEntry: false });
        // A report already there is written over: it must be a file this command can write.
        if (existing) accessSync(resolve(given.report), fsConstants.W_OK);
        return statSync(folder).isDirectory() && !(existing?.isDirectory() ?? false);
      } catch {
        return false;
      }
    })();
    if (!writable) usage(`--report's folder ${folder} is not a folder this command can write in, or the report's path is a folder or a file it can't write.`);
  }
  // The eval's modules once its flags are checked: a refused call never waits on loading them.
  const { CaseError, evalTemplate, exitCodeOf, markdownReport } = await import("./template-eval.js");
  const { PackageError } = await import("./templates.js");
  // The first Ctrl-C (or a stop) cancels the run in progress and cleans up what the eval made, as its end does: a run
  // left going would go on spending. A second one leaves at once (stop-signals.ts stopOnce).
  const stop = stopOnce(() => console.error("agentrun-serve eval-template: stopping: cancelling the run in progress and cleaning up (again to leave now)"));
  stop.hook();
  try {
    const report = await evalTemplate({
      dir: resolve(positionals[0]!), cases: given.case, ...(given.runs !== undefined ? { runs: Number(given.runs) } : {}),
      ...(given.server !== undefined ? { server: { baseUrl: given.server, token: token! } } : {}), ...(given["grader-model"] !== undefined ? { graderModel: given["grader-model"] } : {}),
      ...(given.faux !== undefined ? { serve: { faux: resolve(given.faux) } } : {}), ...(given["on-data"] !== undefined ? { data: resolve(given["on-data"]) } : {}),
      // Off the event loop when stderr is a file (line-out.ts): a disk that stalls never holds the runs' renews.
      log: errLine, signal: stop.signal,
    });
    // A stop asked as the eval ended still stops it: no report, 130.
    stop.signal.throwIfAborted();
    if (given.report !== undefined) writeFileSync(resolve(given.report), `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(markdownReport(report));
    return exitCodeOf(report);
  } catch (error) {
    if (stop.signal.aborted) {
      console.error("agentrun-serve eval-template: stopped; no report.");
      return 130;
    }
    if (!(error instanceof PackageError || error instanceof CaseError)) throw error;
    console.error(error.message);
    return 2;
  } finally {
    stop.unhook();
  }
}

// Its code is left as the process's exit code and the process ends on its own, never by process.exit: Node's
// process.exit stops V8's worker threads before the isolate is torn down, so a background compile job waiting for a
// collection only the main thread runs is never woken, and process.exit waits on that thread forever (about 1 in 160
// refusals hung so, after writing their words). The isolate's own teardown wakes such a job first.
if (process.argv[2] === "eval-template") {
  try {
    process.exitCode = await evalTemplateCommand();
  } catch (error) {
    if (!(error instanceof EvalTemplateUsage)) throw error;
    console.error(error.message);
    process.exitCode = 2;
  }
} else if (process.argv[2] === "migrate") {
  // A full plan can exceed a pipe's buffer. Let stdout drain before exiting.
  const { migrateMain } = await import("./store/migrate-command.js");
  process.exitCode = await migrateMain(process.argv.slice(3), defaultData(), USAGE);
} else {
  // The runner process (runner/main.ts): beside the server, its own store connection in --data, claiming runs until SIGTERM
  // or SIGINT. Its exit: 2 bad arguments, 3 a store schema it does not know (or one whose runner floor rose above it while it
  // ran: its runs handed back), 1 anything else, 0 closed. `--check` checks its environment by name (runner-check.ts) and its
  // heartbeat; `--check --env` its environment alone (0 complete, 1 a gap).
  if (process.argv[2] === "runner") {
    const { runnerMain } = await import("./runner/main.js");
    process.exit(await runnerMain(process.argv.slice(3)));
  }

  // The store's schema and runner floor, read-only (store/store-schema.ts), for a deploy's skew check.
  if (process.argv[2] === "store-schema") {
    const { storeSchemaMain } = await import("./store/store-schema.js");
    process.exit(await storeSchemaMain(process.argv.slice(3), defaultData(), USAGE));
  }

  // Agents made before their backend named their workspace, put in one (workspace-backfill.ts); a dry run by default.
  if (process.argv[2] === "workspace-backfill") {
    const { workspaceBackfillMain } = await import("./workspace-backfill.js");
    process.exit(await workspaceBackfillMain(process.argv.slice(3), defaultData(), USAGE));
  }

  if (process.argv[2] === "recensus") {
    const { recensusMain } = await import("./recensus-command.js");
    process.exit(await recensusMain(process.argv.slice(3), commandUsage));
  }

  if (process.argv[2] === "end-computers") {
    const { endComputersMain } = await import("./end-computers.js");
    process.exit(await endComputersMain(process.argv.slice(3), commandUsage));
  }

  if (process.argv[2] === "scrub") {
    const { scrubMain } = await import("./scrub-command.js");
    process.exit(await scrubMain(process.argv.slice(3), commandUsage));
  }

  if (process.argv[2] === "import") {
    const { importCommand } = await import("./import.js");
    process.exit(await importCommand(process.argv.slice(3), USAGE));
  }

  let values;
  try {
    ({ values } = parseArgs({
      // Named, not the default: started by the launcher, this module runs under `node -e`, where the default reads one more.
      args: process.argv.slice(2),
      options: {
        data: { type: "string" },
        listen: { type: "string" },
        port: { type: "string" },
        open: { type: "boolean", default: false },
        faux: { type: "string" },
        "faux-browser": { type: "string" },
        "faux-jev": { type: "string" },
        "faux-parallel": { type: "string" },
        "faux-openrouter": { type: "string" },
        "faux-github": { type: "boolean", default: false },
        "allow-host": { type: "string", multiple: true, default: [] },
        "max-runs": { type: "string" },
        "drain-timeout": { type: "string" },
        documents: { type: "string" },
        // Accepted and ignored: code nodes run in a WebAssembly engine on every server now (runner/code-wasm.ts), so an
        // older start line that names it still starts.
        "allow-code-nodes": { type: "boolean", default: false },
        learning: { type: "string" },
        "no-runner": { type: "boolean", default: false },
        "share-host": { type: "boolean", default: false },
        "harness-module": { type: "string", multiple: true, default: [] },
        "harness-recipe": { type: "string", multiple: true, default: [] },
        "harness-sign-in": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    process.exit(2);
  }
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    console.error(`--port takes a port number\n\n${USAGE}`);
    process.exit(2);
  }
  let publicUrl: string | undefined;
  // Render sets RENDER_EXTERNAL_URL on every web service, so a deploy there is never an open setup.
  const publicName = process.env.AGENTRUN_PUBLIC_URL ? "AGENTRUN_PUBLIC_URL" : process.env.RENDER_EXTERNAL_URL ? "RENDER_EXTERNAL_URL" : undefined;
  if (publicName) {
    const given = process.env[publicName]!;
    const parsed = URL.canParse(given) ? new URL(given) : undefined;
    if (!parsed || !/^https?:$/.test(parsed.protocol)) {
      console.error(`${publicName} takes an http(s) URL\n\n${USAGE}`);
      process.exit(2);
    }
    publicUrl = parsed.href.replace(/\/+$/, "");
  }
  if (values["faux-browser"] && !values.faux) {
    console.error(`--faux-browser goes with --faux\n\n${USAGE}`);
    process.exit(2);
  }
  for (const flag of ["faux-jev", "faux-parallel", "faux-openrouter"] as const) {
    if (values[flag] && !values.faux) {
      console.error(`--${flag} goes with --faux\n\n${USAGE}`);
      process.exit(2);
    }
  }
  if (values["faux-github"] && !values.faux) {
    console.error(`--faux-github goes with --faux\n\n${USAGE}`);
    process.exit(2);
  }
  if (values["allow-code-nodes"] || process.env.AGENTRUN_SERVE_CODE_NODES === "1") process.stderr.write("agentrun-serve: --allow-code-nodes (AGENTRUN_SERVE_CODE_NODES) is no longer read: every server runs code nodes, each in a WebAssembly engine of its own.\n");
  const data = values.data ?? defaultData();
  const given = secret("AGENTRUN_TOKEN") || undefined;
  // More tokens, each with an id (api-token.ts), for a rotation with no caller refused; never printed. A list that cannot
  // be read stops here, in words that hold no secret.
  let givenList: ApiToken[] | undefined;
  try {
    givenList = parseTokens(secret("AGENTRUN_TOKENS"));
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    process.exit(2);
  }
  // The stop is listened for before anything starts: a SIGTERM or SIGINT during the start (a platform's redeploy, the
  // moment the banner shows) is kept, never the default end by signal that cuts what the start began. Once the start has
  // what a stop closes, the stop below takes over (stopOnSignals), and a stop asked meanwhile runs it, through the same
  // drain. A second signal a while after the first, still during the start, is a person who wants out now: exit 130.
  // The signal is kept by name with its time: the stop's line names it once the stop begins.
  let stopping: ((signal: NodeJS.Signals) => void) | undefined;
  let kept: { signal: NodeJS.Signals; at: number } | undefined;
  const signalled = (signal: NodeJS.Signals) => {
    if (stopping) return stopping(signal);
    if (kept === undefined) kept = { signal, at: Date.now() };
    else if (Date.now() - kept.at >= REPEAT_MS) process.exit(130);
  };
  process.on("SIGINT", () => signalled("SIGINT"));
  process.on("SIGTERM", () => signalled("SIGTERM"));
  // AGENTRUN_API_ONLY=1: the run routes alone (api-only.ts), and no owner; a value that is neither on nor off stops here.
  // AGENTRUN_RUN_KEYS=1: each run brings the tool keys this server does not hold (run-keys.ts), read the same way.
  // AGENTRUN_NO_COST_WORDS=1: a served Timeline row's words say no cost; its usage alone carries it (timeline.ts costWords).
  // AGENTRUN_WEB_JEV_OFF=1: Jev ranks and picks nothing (web-run.ts jevWebOf); read where each run's Web is made, and
  // only checked here.
  // AGENTRUN_RUN_WAKES=1: a trigger opens a completed run again, and a run may set its own wakes; only checked here.
  // AGENTRUN_API_ONLY_MCP_ORIGINS: the MCP origins its token may save a per_run server at (api-only.ts), read with it alone.
  // AGENTRUN_HANDOFF=1: a new server stands by and takes the Postgres store over as the old one hands it over (handoff.ts);
  // a value or a bound that cannot be read stops here.
  let handoff: HandoffSettings | undefined;
  let apiOnly: boolean;
  let runKeys: boolean;
  let noCostWords: boolean;
  // --share-host, or AGENTRUN_SHARE_HOST=1: shares under /r/ alone (share-host.ts), with no runner beside the server.
  let shareHost: boolean;
  let sharedStore: boolean;
  let apiOnlyMcpOrigins: string[];
  // AGENTRUN_API_ONLY_WORKSPACE_MCP_PUBLIC_HTTPS=1: a workspace's per_run MCP server at any public https origin, read with
  // AGENTRUN_API_ONLY alone.
  let workspaceMcpPublicHttps: boolean;
  // AGENTRUN_WORKSPACE_TOKENS: the tokens whose every request names its workspace (workspace-scope.ts); the start checks them.
  const workspaceTokens = workspaceTokenIds(process.env[WORKSPACE_TOKENS_ENV]);
  // AGENTRUN_EXISTING_COMPUTER_TOKENS: the tokens that may start a run on a computer that exists already; the start checks them.
  const existingComputerTokens = workspaceTokenIds(process.env[EXISTING_COMPUTER_TOKENS_ENV]);
  try {
    handoff = handoffSettingsOf(process.env);
    sharedStore = switchFrom(SHARED_STORE_ENV);
    apiOnly = switchFrom(API_ONLY_ENV);
    runKeys = switchFrom(RUN_KEYS_ENV);
    noCostWords = switchFrom(NO_COST_WORDS_ENV);
    shareHost = values["share-host"] === true || switchFrom(SHARE_HOST_ENV);
    switchFrom(WEB_JEV_OFF_ENV);
    switchFrom(RUN_WAKES_ENV);
    switchFrom(RUN_TEAMS_ENV);
    switchFrom(DIAL_HANDOVER_ENV);
    switchFrom(OWNED_COMPUTERS_ENV);
    switchFrom(KEEP_UNSAVED_ENV);
    pageGuardFrom(process.env);
    resultGuardFrom(process.env);
    webResultGuardFrom(process.env);
    apiOnlyMcpOrigins = apiOnly ? apiOnlyMcpOriginsFrom(process.env[API_ONLY_MCP_ORIGINS_ENV]) : [];
    workspaceMcpPublicHttps = apiOnly && switchFrom(WORKSPACE_MCP_PUBLIC_HTTPS_ENV);
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    process.exit(2);
  }
  // The launch hook: the URL from the environment, its secret as the server holds its own (by name, on the launcher's
  // list); half set or malformed stops here, in words that never hold the secret.
  let launchHook: LaunchHook | undefined;
  try {
    launchHook = launchHookFrom({ url: process.env[LAUNCH_HOOK_URL_ENV], secret: secret(LAUNCH_HOOK_SECRET_ENV) });
  } catch (error) {
    console.error(`agentrun-serve: ${(error as Error).message}`);
    process.exit(2);
  }
  // The message check (message-check.ts): AGENTRUN_MESSAGE_CHECK=1 with the launch hook, else off; any other value, or 1
  // with no hook, stops here.
  let messageCheck = false;
  try {
    messageCheck = messageCheckFrom(process.env[MESSAGE_CHECK_ENV], launchHook);
  } catch (error) {
    console.error(`agentrun-serve: ${(error as Error).message}`);
    process.exit(2);
  }
  // The phone calls (phone-calls.ts): AGENTRUN_PHONE_CALLS=1 makes this server the one that holds a phone provider's key and
  // calls its vendor for its runners; unset, empty or 0, off; any other value stops here.
  const phoneValue = process.env[PHONE_CALLS_ENV]?.trim() ?? "";
  if (!["", "0", "1"].includes(phoneValue)) {
    console.error(`agentrun-serve: ${PHONE_CALLS_ENV} is 1 (this server makes a phone provider's calls for its runners) or unset; ${JSON.stringify(phoneValue)} is neither`);
    process.exit(2);
  }
  const phoneCalls = phoneValue === "1";
  // The email hook, read as the launch hook is: half set or malformed stops here, in words that never hold the secret.
  let emailHook: LaunchHook | undefined;
  try {
    emailHook = emailHookFrom({ url: process.env[EMAIL_HOOK_URL_ENV], secret: secret(EMAIL_HOOK_SECRET_ENV) });
  } catch (error) {
    console.error(`agentrun-serve: ${(error as Error).message}`);
    process.exit(2);
  }
  // The outbound webhook the operator sets here, as the launch hook is: half set or malformed stops here, in words that
  // never hold the secret.
  let envWebhook: EnvWebhook | undefined;
  try {
    envWebhook = webhookFromEnv({ url: process.env[WEBHOOK_URL_ENV], secret: secret(WEBHOOK_SECRET_ENV) });
  } catch (error) {
    console.error(`agentrun-serve: ${(error as Error).message}`);
    process.exit(2);
  }
  // Which recipe each --harness-recipe NAME resolved to, said before the start: one AgentRun ships (resolveRecipe), and a
  // name a file here also holds refuses the start, saying both.
  if (harnessRecipesOf(values["harness-recipe"], process.env).length) {
    const { loadRecipe, RecipeRefused, recipeSaid, resolveRecipe } = await import("./harness-recipe.js");
    for (const given of harnessRecipesOf(values["harness-recipe"], process.env)) {
      let resolved: { file: string; bundled: boolean };
      try {
        resolved = resolveRecipe(given);
      } catch (error) {
        if (!(error instanceof RecipeRefused)) throw error;
        console.error(`agentrun-serve: --harness-recipe ${given}: ${error.message}`);
        process.exit(2);
      }
      // A refused recipe's words are the start's own, as for a file (the harness table loads each).
      if (resolved.bundled) {
        let label = given;
        try {
          label = loadRecipe(resolved.file).recipe.label;
        } catch {}
        console.error(recipeSaid(label, resolved.file, true));
      }
    }
  }
  const accounts = !apiOnly && !shareHost && process.env.AGENTRUN_ACCOUNTS !== "0";
  // No runner beside a share host, as --no-runner.
  const noRunner = values["no-runner"] === true || shareHost;
  // The address first (listen-first.ts): the port bound and named before the rest of the server loads, then answering that
  // the server is warming until it takes the socket over. A port already taken is left to the start's own listen below,
  // which waits for a server it replaces, as it always has: no early line then. The banner's "Open " line still means ready.
  let early: Awaited<ReturnType<typeof listenFirst>>;
  try {
    early = await listenFirst({ host: values.listen ?? DEFAULT_HOST, port, data, env: process.env, ...(handoff ? { hold: { ms: handoff.holdMs, max: handoff.holdMax, release: Math.min(handoff.holdRelease, shedSettingsOf(process.env)?.callerReads ?? handoff.holdRelease) } } : {}) });
  } catch (error) {
    console.error(`agentrun-serve: ${(error as Error).message}`);
    process.exit(1);
  }
  if (early) console.log(`Starting ${publicUrl ?? urlOf(early, values.listen ?? DEFAULT_HOST)}/ (warming: health says so and the API answers 503 until the server is ready)`);
  // With SENTRY_DSN set, an error nothing handled is a fatal Sentry issue before the exit (sentry.ts crashExit), as Node
  // would exit on it anyway; with none, no handler is added and Node's own end stands.
  if (sentryOn(process.env)) {
    const crashed = crashExit((line) => void writeSync(2, line), (code) => process.exit(code));
    process.on("uncaughtException", crashed);
    process.on("unhandledRejection", crashed);
  }
  const [{ fauxEnvOf, startServe }, { besideRunnerOptions, besideStopping, runnerBeside }, { earlierDataRefusal, startedWith }, { canOpen }] = await Promise.all([import("./server.js"), import("./runner/beside.js"), import("./adapters.js"), import("./host.js")]);
  // How it was started, for the hints that start it again (adapters.ts npxLine): itself and its runs read it.
  Object.assign(process.env, startedWith({ ...(values.port !== undefined ? { port: values.port } : {}), open: values.open === true }));
  let serve: Serve;
  let serveOptions: ServeOptions;
  // The anonymous counts start once the server has (below); a feature used before then, in the start's first moment, is not counted.
  let used: ((event: UsageEventName) => void) | undefined;
  const trustedProxies = (process.env.AGENTRUN_TRUSTED_PROXIES ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  try {
    serve = await startServe(serveOptions = {
      // The owner lock on a Postgres store lost for good: this server can serve nothing more, so it exits non-zero and its
      // platform starts it again, rather than answer 503 for as long as it runs.
      onStoreLost: (error) => {
        console.error(`agentrun-serve: ${error.message}`);
        process.exit(1);
      },
      onUsage: (event) => used?.(event),
      data, port, ...(values.port === undefined ? { nextFreePort: true } : {}), ...(early ? { listener: early } : {}), ...(handoff ? { handoff } : {}), ...(sharedStore ? { sharedStore } : {}), ...(values.listen ? { host: values.listen } : {}), ...(given ? { token: given } : {}), ...(givenList ? { tokens: givenList } : {}), ...(workspaceTokens.length ? { workspaceTokens } : {}), ...(existingComputerTokens.length ? { existingComputerTokens } : {}), ...(values.faux ? { faux: values.faux } : {}), ...(values["faux-browser"] ? { fauxBrowser: values["faux-browser"] } : {}), ...(values["faux-jev"] ? { fauxJev: values["faux-jev"] } : {}), ...(values["faux-parallel"] ? { fauxParallel: values["faux-parallel"] } : {}), ...(values["faux-openrouter"] ? { fauxOpenrouter: values["faux-openrouter"] } : {}), ...(values["faux-github"] ? { fauxGitHub: true } : {}), allowHosts: values["allow-host"],
      ...(values["max-runs"] !== undefined ? { maxRuns: Number(values["max-runs"]) } : {}),
      // The owner's harness modules: --harness-module, else AGENTRUN_SERVE_HARNESS_MODULES (harness-table.ts).
      ...(harnessModulesOf(values["harness-module"], process.env).length ? { harnessModules: harnessModulesOf(values["harness-module"], process.env) } : {}),
      // And its harness recipes: --harness-recipe, else AGENTRUN_SERVE_HARNESS_RECIPES (harness-table.ts).
      ...(harnessRecipesOf(values["harness-recipe"], process.env).length ? { harnessRecipes: harnessRecipesOf(values["harness-recipe"], process.env) } : {}),
      // Their runs on the owner's own sign-in, only as the owner says it here (no setting names it) and the start proves.
      ...(values["harness-sign-in"] ? { harnessSignIn: true } : {}),
      ...(values["drain-timeout"] ? { drainTimeout: values["drain-timeout"] } : {}), ...(values.documents ? { documents: values.documents } : {}), ...(values.learning !== undefined ? { learning: values.learning as LearningMode } : {}), log: outLine, logFd: 1,
      // The public address is the server's with accounts on or off: the Host names it serves, the webhook URLs it gives.
      ...(publicUrl && publicName ? { publicUrl, publicUrlFrom: publicName } : {}),
      ...(accounts ? { accounts, openSetup: !publicUrl, countSessions: true } : {}), ...(apiOnly ? { apiOnly } : {}), ...(shareHost ? { shareHost } : {}), ...(launchHook ? { launchHook } : {}), ...(messageCheck ? { messageCheck } : {}), ...(phoneCalls ? { phoneCalls } : {}), ...(emailHook ? { emailHook } : {}), ...(envWebhook ? { envWebhook } : {}), ...(runKeys ? { runKeys } : {}), ...(noCostWords ? { noCostWords } : {}),
      ...(apiOnlyMcpOrigins.length ? { apiOnlyMcpOrigins } : {}), ...(workspaceMcpPublicHttps ? { workspaceMcpPublicHttps } : {}),
      // The proxies whose X-Forwarded-For the sign-in limit reads (comma-separated); none unless set.
      ...(trustedProxies.length ? { trustedProxies } : {}),
      // A local install only as its operator says, never inferred: an MCP server on loopback is refused without it.
      ...(process.env.AGENTRUN_MCP_ALLOW_LOOPBACK === "1" ? { mcpLoopback: true } : {}),
      // No runner beside this server: a paired computer's socket stays here, where no run reaches it, which the pairing says.
      ...(noRunner ? { runnerApart: true } : {}),
    });
  } catch (error) {
    // A data directory an earlier version wrote, refused on a start `npx @parcha/agentrun` made: the ways on as that command
    // (adapters.ts earlierDataRefusal). Any other start keeps the refusal's own words.
    console.error(`agentrun-serve: ${earlierDataRefusal(error, data, process.env) ?? (error as Error).message}`);
    process.exit(1);
  }
  // The start launches one runner beside the server on the same data dir (design: "server and runner"): it claims and runs
  // every run, sharing only the store. With --no-runner the server runs alone, so the operator starts one or more separate
  // `agentrun runner --data DIR` processes on the same data directory instead. The runner holds what the server's flags say
  // (besideRunnerOptions): at most --max-runs runs at once, the rest waiting queued, and on the stop each busy run finishes
  // its turn for up to --drain-timeout.
  let runnerProc: Awaited<ReturnType<typeof runnerBeside>> | undefined;
  // Anonymous usage counts (docs/telemetry.md). It hears each run's end from the runner beside the server (with --no-runner it
  // counts no runs), and each use of suggested agents from the server (onUsage).
  const telemetry = startTelemetry({ data: resolve(data), ...(values.faux ? { faux: true } : {}) });
  used = telemetry.used;
  const { loops, loopsTold, drainMs } = besideRunnerOptions(serveOptions, process.env);
  // A stop asked during the server's start starts no runner: nothing is claimed for the stop to cut.
  if (!noRunner && kept === undefined) {
    try {
      // The beside-runner sees the server's test switches (server.ts fauxEnvOf: --faux and its modules), which the CLI hands
      // the server as options, never through this process's environment: without them a --faux start's runner looks its faux
      // model up in pi-ai's own catalog and every run fails on its first request. A test switch this process inherited from
      // its shell is taken out first, as the server's own environment drops it (runner/main.ts besideRunEnv).
      const { besideRunEnv } = await import("./runner/main.js");
      // With the computer janitor: what a crashed runner of this server left is ended (never under --faux). With the
      // server's AttachHub and the name and incarnation the server gave it (Serve.beside): a paired computer's socket is in
      // this process, and this runner's run holds it under a route that names it, so a runner apart (its own process,
      // relaying through this server) takes it for no other run meanwhile. Its runs reach an MCP server on loopback only
      // when this server is a local install (Serve.localInstall).
      // Each run a process of its own, as a user of its own where the image's helper can switch (run-child-host.ts).
      runnerProc = await runnerBeside(data, { loops, loopsTold, drainMs, env: besideRunEnv(process.env, fauxEnvOf(serveOptions)), janitor: true, ownProcesses: true, hub: serve.attachHub, beside: serve.beside, dial: serve.dial, mcpLoopback: serve.localInstall, mcpOwn: serve.own, serverFacts: serve.serverFacts, ollamaHost: serve.ollamaHost, onRunEnded: telemetry.runEnded });
    } catch (error) {
      // A run isolation the runner cannot give (run-child-host.ts runIsolationOf) is said, and the server serves on with no
      // runner, as the runner subcommand stays up claiming nothing (runner/main.ts): a platform that restarts a stopped
      // container would otherwise loop on it.
      const { RunIsolationRefused } = await import("./runner/run-child-host.js");
      if (!(error instanceof RunIsolationRefused)) {
        console.error(`agentrun-serve: the runner could not start: ${(error as Error).message}`);
        await serve.close();
        process.exit(1);
      }
      console.error(`agentrun-serve: ${error.message}`);
      // And said in the store, as the runner subcommand says it (presence.ts): while no runner that claims is there, the
      // server refuses a launch in these words and fails the runs left queued, never queueing one for good.
      serve.refuseRuns(error.message);
    }
  }
  // A token from the environment is the operator's already, and the stored one is printed by the start that made it only.
  const source = given ? "env" : givenList ? "list" : serve.tokenMade ? "made" : "file";
  for (const line of banner({ url: serve.url, baseUrl: serve.baseUrl, data, token: serve.token, source, tokenIds: serve.tokenIds, accounts, ...(apiOnly ? { apiOnly } : {}), ...(shareHost ? { shareHost } : {}), ...(serve.launchCode ? { launchCode: serve.launchCode } : {}), ...(shareHost ? {} : { boxes: serve.boxesLine }), ...(values.listen ? { listen: values.listen } : {}), ...(publicUrl ? { publicUrl } : {}) })) console.log(line);
  if (launchHook) console.log(`Launch hook (${LAUNCH_HOOK_URL_ENV}): trigger firings go to ${hookOrigin(launchHook)}, whose host starts their runs; this server starts none for them.`);
  if (messageCheck) console.log(`Message check (${MESSAGE_CHECK_ENV}=1): each Codex client's turn, and each message a console key or session sends, goes to the launch hook's host first; one it refuses, or that it does not answer, is not written.`);
  if (emailHook) console.log(`Email hook (${EMAIL_HOOK_URL_ENV}): each email_send goes to ${hookOrigin(emailHook)}, whose host sends it; this server reads no mailbox.`);
  if (envWebhook) console.log(`Webhook (${WEBHOOK_URL_ENV}): messages go to ${shownUrl(envWebhook.url)}, signed with ${WEBHOOK_SECRET_ENV}; /v2/settings/webhook reads it and changes nothing.`);
  // Open setup (no public address, a loopback listener): the link that sets the password. Any other start printed the
  // setup link with its code as the code was made (owner.ts).
  if (serve.setupUrl && serve.setupOpen) console.log(`Set your password: ${serve.setupUrl} (the first visit sets it)`);
  // The notice of the anonymous counts, once, on stderr: the npx command passes stderr through and keeps stdout to itself.
  if (telemetry.notice) console.error(telemetry.notice);
  // The console's page, once the server listens: never its sign-in link, whose token would sit in the opener's arguments
  // and the browser's history. With no owner yet, the setup page instead, its code filled in when setup takes one: the
  // first visit sets the password with nothing to look up. That code works once and for 30 minutes, unlike the token, so
  // the opener's arguments and the browser's history hold nothing that outlasts the setup.
  // API-only: there is no console, so nothing to open.
  if (values.open && !apiOnly && !shareHost && canOpen(process.env)) spawn(process.platform === "darwin" ? "open" : "xdg-open", [serve.setupUrl ?? `${publicUrl ?? serve.url}/`], { stdio: "ignore", detached: true, env: openerEnv(process.env) }).on("error", () => {}).unref();
  const record = join(resolve(data), SERVER_FILE);
  // The record goes only while it is this server's: a server that takes the lock next writes its own, which this stop must
  // not remove. One stop per press or process-manager stop; a later signal, or a stop past its deadline, stops at once
  // (stop-signals.ts). The stop is in place before the record is written: a SIGTERM sent the moment the record appears is
  // a clean stop that removes it, never the default end by signal that leaves it behind.
  const stop = stopOnSignals({
    close: () => {
      removeOwnRecord(record);
      // A drain that has runs to wait on says so, as a run's own process did on the server's stop.
      const busy = runnerProc?.runner.held().length ?? 0;
      if (busy > 0 && drainMs > 0) console.error(`agentrun-serve: stopping: waiting up to ${Math.ceil(drainMs / 1000)} s for ${busy} ${busy === 1 ? "run" : "runs"} to finish ${busy === 1 ? "its turn" : "their turns"}`);
      // The counts' last write (telemetry.ts) is waited for once the runner has said its last run's end.
      // Then the log records still batched (line-out.ts), within the lines' own bound; with SENTRY_DSN, the issues of
      // faults met just before the stop, within the same bound (sentry.ts flushFaults); and the request spans still
      // batched (otel/request-spans.ts), within the traces' own bound (tracer.ts), which a server alone flushes here.
      // A handoff drains first (handoff.ts): the requests this server accepted are answered before anything closes.
      return (serve.handOver?.() ?? Promise.resolve())
        .then(() => Promise.all([(runnerProc?.close() ?? Promise.resolve()).then(() => telemetry.close()), serve.close()]))
        .then(() => Promise.all([flushLogRecords(LINES_FLUSH_MS), flushFaults(SENTRY_FLUSH_MS), flushTraces()]))
        .then(() => undefined);
    },
    // The stop's deadline waits out the runner's whole close: its drain, then the stop of the loops left, so a run's end
    // and release are never cut short (besideStopping). A handoff's drain runs before all of it, so its bound is added.
    stopping: () => {
      const closing = runnerProc ? besideStopping(serve.stopping(), runnerProc.runner.held().length, drainMs) : serve.stopping();
      return handoff ? { runs: closing.runs, boundMs: closing.boundMs + drainBoundMs(handoff) } : closing;
    },
    done: (code) => (removeOwnRecord(record), process.exit(code)),
    say: (line) => console.error(line),
  });
  stopping = stop;
  // Written whole under a name of its own, then renamed into place: a reader in another process (the npx command, a test
  // waiting for this server) that finds the record reads all of it, never a file made but not yet filled.
  writeDurableSync(record, `${JSON.stringify({ base_url: serve.baseUrl, pid: process.pid, ...(serve.tokenFile ? { token_file: serve.tokenFile } : {}) })}\n`);
  chmodSync(record, 0o600);
  // A stop asked during the start runs now, as one asked from here on would.
  if (kept !== undefined) stop(kept.signal, kept.at);
}
