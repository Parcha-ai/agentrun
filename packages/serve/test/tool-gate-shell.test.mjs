// The kernel's background tools run commands in the run's box as bash does, so bash's permission holds them:
// each maps to bash's settings key (tool-gate.ts settingsKeyOf), on every harness and under claude-agent's
// mcp__hands__ names, and none of them is a settings key of its own. bash: deny refuses bash and all five, saying they
// follow bash's setting. bash: allow runs them. Under bash: ask only the calls that start or feed a process ask
// (bash_background, bash_input, and bash itself), each asked under its own name, so an approval runs it, never bash.
// The calls that only watch or end a process this run started (bash_output, bash_list, bash_signal) run unasked, on
// this run's own ids only: another run's id, or one never started, is the tool's own "no background process" answer.
// capabilities and an agent's tools show the same split, so what the console shows is what the gate enforces.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_TOOLS } from "@parcha/agentrun-kernel/kernel";
import { permissionFrom } from "../dist/tool-gate.js";
import { builtinKeyOf, runnerGate } from "./gate-support.mjs";
import { loadToolSettings, settingsIssues, TOOL_SETTINGS_KEY } from "../dist/tool-plane.js";
import { openSqliteStore, STORE_FILE } from "../dist/store/sqlite/store.js";
import { dockerHost } from "./docker-host-fake.mjs";
import { agent, follow, runDir, scratch, serve, withEnv } from "./support.mjs";

/** The gate's answer for a call of `name` on a pi run with the server's `settings`, and the name it is asked under. */
async function onPi(settings, name, { overrides = {}, approvers = true } = {}) {
  const runGate = runnerGate({ settings, overrides, approvers });
  return { decided: await runGate.decide(name, { command: "sleep 1" }), askedAs: runGate.askedAs(name) };
}

test("each background tool is held to bash's settings key, on every harness, and is no settings key of its own", () => {
  assert.equal(BACKGROUND_TOOLS.length, 5);
  for (const name of BACKGROUND_TOOLS) {
    for (const harness of ["pi", "claude-agent", "codex", "opencode"]) assert.equal(builtinKeyOf(harness, name), "bash", `${harness} ${name}`);
    assert.deepEqual(settingsIssues({ [name]: { permission: "deny" } }).map((issue) => [issue.field, issue.reason]), [[name, "not_allowed"]], `${name} is set by bash`);
  }
});

const STARTERS = ["bash_background", "bash_input"];
const WATCHERS = ["bash_output", "bash_list", "bash_signal"];

test("bash: deny refuses bash and each background tool, saying they follow bash's setting; bash: allow runs each", async () => {
  const bash = await onPi({ bash: { permission: "deny" } }, "bash");
  assert.deepEqual(bash.decided, { deny: "Permission denied: bash is set to deny on this server. It was not run: nothing was sent and nothing was charged. Don't retry it." });
  for (const name of BACKGROUND_TOOLS) {
    const denied = await onPi({ bash: { permission: "deny" } }, name);
    assert.deepEqual(denied.decided, { deny: `Permission denied: ${name} follows bash's setting, which is deny on this server. It was not run: nothing was sent and nothing was charged. Don't retry it.` }, name);
    assert.equal((await onPi({ bash: { permission: "allow" } }, name)).decided, "allow", name);
  }
});

test("bash: ask asks only the calls that start or feed a process, each under its own name; bash_output, bash_list and bash_signal run unasked, even where no one can approve", async () => {
  for (const name of STARTERS) {
    // Asked under its own name, so the call an approval runs is its own, never bash's.
    assert.deepEqual(Object.values(await onPi({ bash: { permission: "ask" } }, name)), ["ask", name], name);
  }
  for (const name of WATCHERS) {
    assert.equal((await onPi({ bash: { permission: "ask" } }, name)).decided, "allow", `${name} runs unasked`);
    // Accounts off: nothing to approve, so it still runs, where bash_background is refused.
    assert.equal((await onPi({ bash: { permission: "ask" } }, name, { approvers: false })).decided, "allow", `${name} with no approver`);
  }
  assert.ok((await onPi({ bash: { permission: "ask" } }, "bash_background", { approvers: false })).decided.deny, "bash_background with no approver is refused");
  // The agent's own bash: ask over the server's allow gives the same split.
  assert.equal((await onPi({ bash: { permission: "allow" } }, "bash_output", { overrides: { bash: { permission: "ask" } } })).decided, "allow");
  assert.equal((await onPi({ bash: { permission: "allow" } }, "bash_background", { overrides: { bash: { permission: "ask" } } })).decided, "ask");
});

test("fail closed stays closed: with no settings ever read, the watchers ask as every tool does, under their own names, never run", async () => {
  // Cut off mid-write and never read whole: the gate has no settings, so its ask is its own, not bash's.
  const gate = runnerGate({ settings: '{"bash":{"permission":"as' });
  for (const name of ["bash", ...BACKGROUND_TOOLS]) assert.equal(gate.policy(name), "ask", name);
  for (const name of WATCHERS) assert.deepEqual([await gate.decide(name, { id: "1" }), gate.askedAs(name)], ["ask", name], name);
});

/** What watcher `name`'s call gets at a run's gate with the server's stored `settings` (or the read `server` gives, as a
 *  runner reads it from the store: loadToolSettings) and agent `overrides`: the gate's answer, the name it is asked under,
 *  and its permission. */
async function watcherAt(settings, name, overrides = {}, server) {
  const runGate = runnerGate({ settings: server ? () => server : settings, overrides });
  return { decided: await runGate.decide(name, { id: "1" }), askedAs: runGate.askedAs(name), policy: runGate.policy(name) };
}

test("only a valid ask set in a settings layer lets the watchers run unasked: bash set to a value not offered reads ask for bash and the watchers alike, from the server's settings or the agent's own", async () => {
  for (const name of ["bash_output", "bash_signal"]) {
    const at = await watcherAt({ bash: { permission: "maybe" } }, name);
    assert.deepEqual([at.policy, at.decided, at.askedAs], ["ask", "ask", name], `server ${name}`);
  }
  for (const name of ["bash_output", "bash_signal"]) {
    const at = await watcherAt(undefined, name, { bash: { permission: "maybe" } });
    assert.deepEqual([at.policy, at.decided, at.askedAs], ["ask", "ask", name], `agent ${name}`);
  }
  // What capabilities and an agent's tools read: ask, never allow and never the value as written.
  for (const name of ["bash", ...BACKGROUND_TOOLS]) {
    assert.deepEqual(permissionFrom(name, {}, { bash: { permission: "maybe" } }), { permission: "ask", from: "agent" }, `agent ${name}`);
  }
  // A valid ask set in a layer still lets them run.
  assert.deepEqual(permissionFrom("bash_output", { bash: { permission: "ask" } }), { permission: "allow", from: "server" });
});

/** Puts the server's tool-settings row in the store at `data` before a server starts on it (it reads the row once, at start). */
async function plantToolSettings(data, settings) {
  const store = await openSqliteStore({ file: join(data, STORE_FILE), role: "server" });
  try {
    await store.settings.put(TOOL_SETTINGS_KEY, settings);
  } finally {
    await store.close();
  }
}

/** The store at `data` beside a live server, opened as a runner opens it: `read(store)`'s answer. */
async function besideServer(data, read) {
  const store = await openSqliteStore({ file: join(data, STORE_FILE), role: "runner" });
  try {
    return await read(store);
  } finally {
    await store.close();
  }
}

test("capabilities agree: a server whose stored settings set bash to a value not offered shows ask for bash and every background tool", async (t) => {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(data, { recursive: true });
  await plantToolSettings(data, { bash: { permission: "maybe" } });
  const { api } = await serve(t, { data });
  const caps = Object.fromEntries((await api("GET", "/capabilities")).body.tools.map((tool) => [tool.name, tool]));
  for (const name of ["bash", ...BACKGROUND_TOOLS]) assert.equal(caps[name].permission, "ask", `capabilities ${name}`);
  // The settings as served say what is in force, with nothing internal in them.
  const served = (await api("GET", "/settings/tools")).body;
  assert.deepEqual(served.bash, { permission: "ask" });
});

test("the stand-in for a value not offered survives a save of the whole map, an explicit ask, and a restart: the watchers still ask, and the stored row keeps the value as written", { timeout: 120_000 }, async (t) => {
  const { mkdir } = await import("node:fs/promises");
  const data = join(await scratch(t), "agents");
  await mkdir(data, { recursive: true });
  await plantToolSettings(data, { bash: { permission: "maybe" } });
  const stored = () => besideServer(data, (store) => store.settings.get(TOOL_SETTINGS_KEY));
  const watchersAsk = async (api, at) => {
    const caps = Object.fromEntries((await api("GET", "/capabilities")).body.tools.map((tool) => [tool.name, tool]));
    for (const name of WATCHERS) assert.equal(caps[name].permission, "ask", `${at}: capabilities ${name}`);
    // A run's gate on the settings as its runner reads them from the store (runner/adapter-run-spec.ts loadToolSettings).
    const server = await besideServer(data, loadToolSettings);
    for (const name of ["bash_output", "bash_signal"]) {
      const gate = await watcherAt(undefined, name, {}, server);
      assert.deepEqual([gate.policy, gate.decided, gate.askedAs], ["ask", "ask", name], `${at}: the gate ${name}`);
    }
    assert.equal((await stored())?.bash?.permission, "maybe", `${at}: the stored row keeps bash as written`);
  };
  await t.test("an unrelated save of the whole map, as the console sends it", async (t2) => {
    const { api } = await serve(t2, { data });
    const served = (await api("GET", "/settings/tools")).body;
    assert.deepEqual(served.bash, { permission: "ask" });
    const put = await api("PUT", "/settings/tools", { ...served, web_fetch: { ...served.web_fetch, permission: "deny" } });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal((await stored())?.web_fetch?.permission, "deny", "the change itself is saved");
    await watchersAsk(api, "after the save");
    // The owner's explicit ask is the same ask on the wire: it keeps the stand-in (the console's own control is the choice).
    assert.equal((await api("PUT", "/settings/tools", { bash: { permission: "ask" } })).status, 200);
    await watchersAsk(api, "after an explicit ask");
  });
  // A restart reads the row again.
  const { api } = await serve(t, { data });
  await watchersAsk(api, "after a restart");
  // A different permission is a choice, written as given.
  assert.equal((await api("PUT", "/settings/tools", { bash: { permission: "deny" } })).status, 200);
  assert.equal((await stored())?.bash?.permission, "deny");
});

test("no setting of a watcher's own lifts bash's deny or ask: a run's gate reads bash's key for each, under claude-agent too", () => {
  const lifted = runnerGate({ settings: { bash: { permission: "deny" }, bash_output: { permission: "allow" } }, overrides: { bash_output: { permission: "allow" }, bash_signal: { permission: "allow" } } });
  for (const name of [...WATCHERS, ...STARTERS]) assert.equal(lifted.policy(name), "deny", name);
  const claude = runnerGate({ harness: "claude-agent", settings: { bash: { permission: "ask" } }, overrides: { bash_background: { permission: "allow" } } });
  for (const name of WATCHERS) assert.equal(claude.policy(name), "allow", name);
  for (const name of STARTERS) assert.equal(claude.policy(name), "ask", name);
  assert.equal(claude.policy("Bash"), "ask");
});

test("with bash: ask, capabilities and an agent's tools show ask for bash, bash_background and bash_input, and allow for the watchers, each from bash's setting, with bash's choices", async (t) => {
  const { api } = await serve(t);
  const byName = (tools) => Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.equal((await api("PUT", "/settings/tools", { bash: { permission: "ask" } })).status, 200);
  const caps = byName((await api("GET", "/capabilities")).body.tools);
  for (const name of ["bash", ...STARTERS]) assert.deepEqual([caps[name].permission, caps[name].permissions], ["ask", caps.bash.permissions], `capabilities ${name}`);
  for (const name of WATCHERS) assert.deepEqual([caps[name].permission, caps[name].permissions], ["allow", caps.bash.permissions], `capabilities ${name}`);
  assert.ok(caps.bash.permissions.includes("ask"));
  const asks = await api("POST", "/agents", agent("asks", { place: { mode: "sandbox", box: "docker" }, tools: ["bash", ...BACKGROUND_TOOLS] }));
  assert.equal(asks.status, 201, JSON.stringify(asks.body));
  const shown = byName((await api("GET", "/agents/asks")).body.tools);
  for (const name of ["bash", ...STARTERS]) assert.deepEqual([shown[name]?.permission, shown[name]?.permission_from], ["ask", "server"], `agent ${name}`);
  for (const name of WATCHERS) assert.deepEqual([shown[name]?.permission, shown[name]?.permission_from], ["allow", "server"], `agent ${name}`);
  const made = await api("POST", "/agents", agent("boxed", { place: { mode: "sandbox", box: "docker" }, tools: ["bash", ...BACKGROUND_TOOLS], tool_settings: { bash: { permission: "deny" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const own = byName((await api("GET", "/agents/boxed")).body.tools);
  for (const name of ["bash", ...BACKGROUND_TOOLS]) assert.deepEqual([own[name]?.permission, own[name]?.permission_from], ["deny", "agent"], `agent ${name}`);
});

const PROBE = new URL("./fixtures/faux-probe.mjs", import.meta.url).pathname;
const SANDBOX = { mode: "sandbox", box: "docker" };
const SHELL = ["bash", ...BACKGROUND_TOOLS];

// The Docker computer's daemon file, which the computer package's build:daemon makes (CI's build job does). The fake docker
// never runs it: the provider copies and binds the file.
const DAEMON = fileURLToPath(new URL("../../computer/dist/computerd-linux-amd64", import.meta.url));
const NO_DAEMON = !existsSync(DAEMON) && "no computerd-linux-amd64: run pnpm --filter @parcha/agentrun-computer run build:daemon (CI's build job does)";

/** Each tool call of run `runId` and its whole answer, in order, from its timeline. */
async function answers(api, runId) {
  const { status, body } = await api("GET", `/runs/${runId}/timeline?calls=whole`);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.has_more, false, "the run's rows are one page");
  return body.rows.filter((row) => row.kind === "tool_result").map((row) => ({ tool: row.tool_name, status: row.tool_status, text: row.tool_result_text }));
}

/** A probe run of agent `id` on `server`, making `plan`'s calls in order. */
async function probe(server, id, plan) {
  const run = await server.api("POST", `/agents/${id}/runs`, { input: { content: JSON.stringify({ probe: plan }) } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return run.body.run_id;
}

/** A shell command that waits for `check` to hold, and fails after 100 s. */
const waitFor = (check) => `i=0; until ${check}; do i=$((i+1)); [ $i -le 1000 ] || exit 1; sleep 0.1; done`;

// Each run has a Docker computer of its own, the real provider over the computer package's fake docker and fake computerd
// (docker-host-fake.mjs), so the kernel's tools reach real processes with no Docker. A run's computer is made at its first
// command or file call, and until then the watchers answer without asking any: run B first writes a file, so its watchers'
// answers come from a computer of its own. The order is the runs' own records: run B starts once run A's timeline has its
// process's start and its log's line, and run A goes on, to look at its process through its own tools, only when the test
// lets it, after run B has ended.
test("the watchers reach only this run's own processes: another run's id, live in its own box, is the tool's own no-such answer, and nothing of it is read or signalled", { timeout: 150_000, skip: NO_DAEMON }, async (t) => {
  const docker = dockerHost({ computerd: true });
  withEnv(t, { PATH: `${docker.dir}:${process.env.PATH}`, AGENTRUN_BOXES: "docker" }, ["AGENTRUN_DOCKER_IMAGE", "AGENTRUN_BOX_ALLOW"]);
  const server = await serve(t, { faux: PROBE });
  const { api } = server;
  assert.equal((await api("PUT", "/settings/tools", { bash: { permission: "ask" } })).status, 200);
  const made = await api("POST", "/agents", { definition: { id: "bg", name: "bg", instructions: "Probe.", place: SANDBOX, tools: SHELL, tool_settings: { bash: { permission: "allow" } } } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const other = await api("POST", "/agents", { definition: { id: "watcher", name: "watcher", instructions: "Probe.", place: SANDBOX, tools: ["write", ...SHELL] } });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  // Run A starts a process, waits for its line in its log, then stays up until the test lets it go on.
  const runA = await probe(server, "bg", [
    { tool: "bash_background", args: { command: "echo a-secret-line; exec sleep 600" } },
    { tool: "bash", args: { command: waitFor("grep -q a-secret-line background/1/output.log") } },
    { tool: "bash", args: { command: `${waitFor("[ -e go-on ]")}; echo let go` } },
    { tool: "bash_list", args: {} },
    { tool: "bash_output", args: { id: "1" } },
    { tool: "bash_signal", args: { id: "1", signal: "KILL" } },
  ]);
  await follow(api, runA, ["working"], { deadlineMs: 60_000, done: (rows) => rows.filter((row) => row.kind === "tool_result").length === 2 });
  const started = await answers(api, runA);
  assert.deepEqual(started.map((answer) => [answer.tool, answer.status]), [["bash_background", "success"], ["bash", "success"]], JSON.stringify(started));
  assert.match(started[0].text, /^Started background process 1 /);
  // Run B, bash: ask from the server: its watchers run unasked, on its own ids only (it has none), plus a made-up id.
  // The write before them is what makes run B's computer.
  const runB = await probe(server, "watcher", [
    { tool: "write", args: { path: "made", content: "b" } },
    { tool: "bash_output", args: { id: "1" } },
    { tool: "bash_signal", args: { id: "1", signal: "KILL" } },
    { tool: "bash_list", args: {} },
    { tool: "bash_output", args: { id: "77" } },
  ]);
  await follow(api, runB, ["completed"], { deadlineMs: 60_000 });
  const [wrote, ...said] = await answers(api, runB);
  assert.deepEqual([wrote?.tool, wrote?.status], ["write", "success"], JSON.stringify(wrote));
  // The computers docker was asked to run, by their run's label: the egress proxies' containers have no agentrun.computer=1.
  const computers = docker.calls().filter((args) => args[0] === "run" && args.includes("agentrun.computer=1"));
  assert.deepEqual(computers.map((args) => args.find((arg) => arg.startsWith("agentrun.run="))), [`agentrun.run=${runA}`, `agentrun.run=${runB}`], "each run has one computer, its own");
  assert.deepEqual(said, [
    { tool: "bash_output", status: "failed", text: "there is no background process 1 in this run: bash_list shows them" },
    { tool: "bash_signal", status: "failed", text: "there is no background process 1 in this run: bash_list shows them" },
    { tool: "bash_list", status: "success", text: "No background processes in this run's box: bash_background starts one." },
    { tool: "bash_output", status: "failed", text: "there is no background process 77 in this run: bash_list shows them" },
  ]);
  // Run B has ended: run A goes on, and its own tools still find its process running, its log its own, and end it.
  assert.equal((await answers(api, runA)).length, 2, "run A is still held");
  await writeFile(join(runDir(server.data, runA), "work", "go-on"), "");
  await follow(api, runA, ["completed"], { deadlineMs: 60_000 });
  const own = (await answers(api, runA)).slice(2);
  assert.deepEqual(own.map((answer) => [answer.tool, answer.status]), [["bash", "success"], ["bash_list", "success"], ["bash_output", "success"], ["bash_signal", "success"]], JSON.stringify(own));
  assert.match(own[0].text, /let go/);
  assert.match(own[1].text, /^1 of at most \d+ running\.\n1: is running; /, "run A's process is not signalled");
  assert.match(own[2].text, /^Background process 1 is running\. [^\n]*\n\na-secret-line$/);
  assert.match(own[3].text, /^Sent KILL to background process 1: it ended by signal KILL/, "the same call from its own run ends it");
});
