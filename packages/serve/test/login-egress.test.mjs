// AGENTRUN_LOGIN_EGRESS (runner/login-egress.ts): a run on a model login its host supplies runs its CLI only where its
// network can be held: a Claude CLI's to Anthropic, Codex's to the run's own model proxy. A runner that can't hold it
// refuses the run at its claim and says so on the store; the server then refuses the start and leaves the login out of its
// features. Made-up runners and a stand-in jail; the held CLIs themselves are login-egress.test.mjs of
// run-adapters-claude-agent and run-adapters-codex, and a run of each host-model-login.test.mjs and
// host-chatgpt-login.test.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { chatgptServer } from "./host-login-support.mjs";
import { agent, serve, withEnv } from "./support.mjs";
import { mintSecret } from "../dist/standard-webhooks.js";

const { loginEgressOf, loginEgressProblem } = await import("../dist/runner/login-egress.js");
const { keepPresence, loginEgressUnkept, RUNNER_VERSION } = await import("../dist/runner/presence.js");
const { staysInRunner } = await import("../dist/runner/run-child-host.js");
const { modelAccessOf } = await import("../dist/model-access.js");
const { prepareLaunch } = await import("../dist/runs-over-store.js");
const { launchBody, readLaunchBody } = await import("../dist/run-launch.js");
const { writeLearningJudge } = await import("../dist/learning-judge.js");
const { openSqliteStore } = await import("../dist/store/index.js");

const ACCESS = { kind: "host_login", provider: "claude", connection_id: "conn-0001", generation: 3 };
const CHATGPT = { ...ACCESS, provider: "chatgpt" };
const NO_JAIL = "/nonexistent/agentrun-jail";

async function storeOn(t) {
  const dir = mkdtempSync(join(tmpdir(), "login-egress-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}
/** A jail that answers its probe with `line` and `status`. */
function standInJail(dir, line, status) {
  const jail = join(dir, `jail-${status}`);
  writeFileSync(jail, `#!/bin/sh\necho "${line}" >&2\nexit ${status}\n`, { mode: 0o755 });
  return jail;
}
const HELD = "agentrun-jail: pane: network only: no file rule";
/** A jail of a build before it could hold Codex: it holds a Claude CLI, and doesn't know Codex's flags. */
function earlierJail(dir) {
  const jail = join(dir, "jail-earlier");
  writeFileSync(jail, `#!/bin/sh\ncase "$*" in *--hold-stops*) echo "agentrun-jail: usage: pane" >&2; exit 126 ;; esac\necho "${HELD}" >&2\n`, { mode: 0o755 });
  return jail;
}
const REFUSED = "agentrun-jail: gate: a network-only pane's network can't be held here: Landlock is below ABI 4; nothing ran";

test("the setting is off, required, or refused as neither", () => {
  assert.deepEqual(loginEgressOf({}), { mode: "off" });
  assert.deepEqual(loginEgressOf({ AGENTRUN_LOGIN_EGRESS: " off " }), { mode: "off" });
  assert.deepEqual(loginEgressOf({ AGENTRUN_LOGIN_EGRESS: "required" }), { mode: "required", jail: "/usr/local/bin/agentrun-jail" });
  assert.deepEqual(loginEgressOf({ AGENTRUN_LOGIN_EGRESS: "require", AGENTRUN_SCRIPT_JAIL_PATH: "/j" }), { mode: "misset", value: "require" });
});

test("a claim of a run on its host's login is refused where its CLI's network can't be held; another run, or the setting off, is claimed as before", async (t) => {
  const { dir, store } = await storeOn(t);
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  const launch = { input: { content: "Do the task." }, title: "t", place: { mode: "runner" }, harness: "claude-agent", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, modelAccess: modelAccessOf(ACCESS) };
  const runs = { ...store.runs, launch: async () => ({ body: launchBody(launch), sealed: null }) };
  const claim = (env, what = launch) => staysInRunner({ store: { ...store, runs }, sealKey: Buffer.alloc(32, 9), env, data: dir }, "claude-agent", what, "run", { kind: "uid", helper: "/nonexistent/agentrun-runas", first: 0, slots: 1 });
  const required = (jail) => ({ AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SCRIPT_JAIL_PATH: jail });
  const taken = { stays: false, login: undefined };
  assert.deepEqual(await claim({ AGENTRUN_SCRIPT_JAIL_PATH: NO_JAIL }), taken);
  const { modelAccess: _, ...without } = launch;
  assert.deepEqual(await claim(required(NO_JAIL), without), taken);
  for (const [env, why] of [
    [required(NO_JAIL), /can't hold its network \(no jail at \/nonexistent\/agentrun-jail/],
    [required(standInJail(dir, REFUSED, 126)), /can't hold its network \(gate: .*Landlock is below ABI 4/],
    [required(standInJail(dir, "a crash", 3)), /can't hold its network \(.*exit 3/],
    [{ AGENTRUN_LOGIN_EGRESS: "yes" }, /AGENTRUN_LOGIN_EGRESS is "yes", which is neither off nor required/],
  ]) await assert.rejects(claim(env), (error) => error.name === "ClaimRefused" && error.failure === "refused" && why.test(error.message));
  assert.deepEqual(await claim(required(standInJail(dir, HELD, 0))), taken);
  // A run whose server held it is held by a runner without the setting too, or refused there.
  const kept = { ...launch, modelAccess: { ...launch.modelAccess, egress: "required" } };
  assert.deepEqual(readLaunchBody(launchBody(kept)).modelAccess, kept.modelAccess, "its launch keeps it");
  await assert.rejects(claim({ AGENTRUN_SCRIPT_JAIL_PATH: NO_JAIL }, kept), (error) => error.name === "ClaimRefused" && error.failure === "refused" && /can't hold its network/.test(error.message));
  assert.deepEqual(await claim({ AGENTRUN_SCRIPT_JAIL_PATH: standInJail(dir, HELD, 0) }, kept), taken);
  assert.equal(modelAccessOf({ ...ACCESS, egress: "required" }), undefined, "a start's body can't name it");
  assert.equal(readLaunchBody({ ...launchBody(launch), model_access: { ...ACCESS, egress: "maybe" } }), undefined, "one it can't read fails the claim");
});

test("a start the server takes under `required` keeps that on the run; one with the setting off keeps nothing", async () => {
  const revision = { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "claude-agent", model: "anthropic/claude-sonnet-5-5", tools: [] } };
  const started = async (env) => (await prepareLaunch({
    runBodyIssues: () => [], pinnedOf: async () => ({ revision, version: 1 }), inputIssuesOf: async () => [], explainRun: async (issues) => issues,
    told: (error) => error, readyFiles: async () => {}, planeEnv: () => env, fallbackPlace: async () => ({ mode: "runner" }), runnable: async () => ({}),
    toolSettings: () => ({}), modelOf: async () => ({ provider: "anthropic", modelId: "claude-sonnet-5-5" }), serverSecrets: () => [],
  }, { agent: { id: "coder", name: "coder" }, revision, version: 1 }, { input: { content: "hi" }, subagents: { enabled: false }, model_access: ACCESS })).launch.modelAccess;
  assert.deepEqual(await started({ AGENTRUN_LOGIN_EGRESS: "required" }), { ...modelAccessOf(ACCESS), egress: "required" });
  assert.deepEqual(await started({}), modelAccessOf(ACCESS));
});

test("each runner says whether it holds it, and what the server makes of them", async (t) => {
  const { dir, store: { runners, settings } } = await storeOn(t);
  const said = async (name, env) => {
    const presence = keepPresence(runners, name, null, { settings, env, renewMs: 50 });
    t.after(() => presence.close());
    return presence;
  };
  const settled = async (env, want) => {
    for (const end = Date.now() + 10_000; ; await new Promise((resolve) => setTimeout(resolve, 20))) {
      const why = await loginEgressUnkept(runners, settings, env);
      if (want === undefined ? why === undefined : why !== undefined && want.test(why)) return;
      if (Date.now() > end) assert.fail(`still: ${why}`);
    }
  };
  const on = { AGENTRUN_LOGIN_EGRESS: "required" };
  await settled(on, undefined); // no runner is there: a run queues for one, which checks at its claim
  await settled({ AGENTRUN_LOGIN_EGRESS: "maybe" }, /neither off nor required/);
  const holds = await said("holds", { ...on, AGENTRUN_SCRIPT_JAIL_PATH: standInJail(dir, HELD, 0) });
  await settled(on, undefined);
  // One of a build before the setting, or with it off, would run the CLI on its open network.
  await runners.put({ runner: "silent", incarnation: "i-silent", refused: null, version: RUNNER_VERSION, slots: 1 });
  await settled(on, /has not said that it holds it \(silent\)/);
  await settled({}, undefined);
  await runners.remove("silent", "i-silent");
  // One that can't hold it refuses at its claim, whatever this server is set to.
  const cannot = await said("cannot", { ...on, AGENTRUN_SCRIPT_JAIL_PATH: NO_JAIL });
  await settled({}, /can't hold its network \(cannot;/);
  await cannot.close();
  await settled({}, undefined);
  await holds.close();
  assert.deepEqual(await settings.all({ prefix: "runner.login_egress." }), [], "a runner's word goes with it");
});

test("a claim of a run on its host's ChatGPT login is taken where the jail holds Codex, and refused where it can't, by the runner's setting or the run's own, even with a jail that holds a Claude CLI", async (t) => {
  const { dir, store } = await storeOn(t);
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  const launch = { input: { content: "Do the task." }, title: "t", place: { mode: "runner" }, harness: "codex", model: { provider: "chatgpt", modelId: "gpt-6.1-sol" }, modelAccess: modelAccessOf(CHATGPT) };
  const runs = { ...store.runs, launch: async () => ({ body: launchBody(launch), sealed: null }) };
  const claim = (env, what = launch) => staysInRunner({ store: { ...store, runs }, sealKey: Buffer.alloc(32, 9), env, data: dir }, "codex", what, "run", { kind: "uid", helper: "/nonexistent/agentrun-runas", first: 0, slots: 1 });
  const kept = { ...launch, modelAccess: { ...launch.modelAccess, egress: "required" } };
  const earlier = earlierJail(dir);
  assert.equal(await loginEgressProblem({ AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SCRIPT_JAIL_PATH: earlier }), undefined, "it holds a Claude CLI");
  for (const [jail, why] of [[NO_JAIL, /no jail at/], [standInJail(dir, REFUSED, 126), /Landlock is below ABI 4/], [earlier, /can't hold its network/]]) {
    const refused = (error) => error.name === "ClaimRefused" && error.failure === "refused" && /its Codex only where its network is held to the run's own model proxy alone/.test(error.message) && why.test(error.message) && !/Claude|Anthropic/.test(error.message);
    await assert.rejects(claim({ AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SCRIPT_JAIL_PATH: jail }), refused);
    await assert.rejects(claim({ AGENTRUN_SCRIPT_JAIL_PATH: jail }, kept), refused);
    assert.equal((await claim({ AGENTRUN_SCRIPT_JAIL_PATH: jail })).stays, false, "with the setting off it is claimed");
  }
  const holds = standInJail(dir, HELD, 0);
  assert.equal((await claim({ AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SCRIPT_JAIL_PATH: holds })).stays, false);
  assert.equal((await claim({ AGENTRUN_SCRIPT_JAIL_PATH: holds }, kept)).stays, false);
});

test("a server takes a start on a ChatGPT login once each runner said its jail holds Codex, and none while one said it can't", async (t) => {
  const { dir, store: { runners, settings } } = await storeOn(t);
  const on = { AGENTRUN_LOGIN_EGRESS: "required" };
  const why = (env, provider = "chatgpt") => loginEgressUnkept(runners, settings, env, provider);
  const said = (name, jail) => {
    const presence = keepPresence(runners, name, null, { settings, env: { ...on, AGENTRUN_SCRIPT_JAIL_PATH: jail }, renewMs: 50 });
    t.after(() => presence.close());
    return presence;
  };
  const settled = async (env, want, provider) => {
    for (const end = Date.now() + 10_000; ; await new Promise((resolve) => setTimeout(resolve, 20))) {
      const words = await why(env, provider);
      if (want === undefined ? words === undefined : words !== undefined && want.test(words)) return;
      if (Date.now() > end) assert.fail(`still: ${words}`);
    }
  };
  assert.equal(await why(on), undefined, "no runner is there: a run queues for one, which checks at its claim");
  const holds = said("holds", standInJail(dir, HELD, 0));
  await settled(on, undefined);
  // One that said it for a Claude CLI alone, as a build before this one does.
  await runners.put({ runner: "silent", incarnation: "i-silent", refused: null, version: RUNNER_VERSION, slots: 1 });
  await settings.put("runner.login_egress.v1.i-silent", "held");
  await settled(on, undefined, "claude");
  assert.match(await why(on), /has not said that it holds it \(silent\)/);
  assert.equal(await why({}), undefined);
  await runners.remove("silent", "i-silent");
  const cannot = said("cannot", earlierJail(dir));
  await settled({}, /can't hold its network \(cannot;/);
  await settled(on, undefined, "claude");
  await cannot.close();
  await settled({}, undefined);
  await holds.close();
  assert.deepEqual(await settings.all({ prefix: "runner.login_egress_chatgpt." }), [], "a runner's word goes with it");
});

test("over HTTP: a server set to hold a login's network answers a ChatGPT login's start 503 and leaves it out of model_login_providers until its runner said it holds Codex", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_LOGIN_EGRESS: "required" });
  const { api, store } = await serve(t, { runner: false, runnerApart: true, launchHook: { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() } });
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "codex", model: "chatgpt/gpt-6.1-sol" }))).status, 201);
  await store.runners.put({ runner: "open", incarnation: "i-open", refused: null, slots: 1, version: "0.1.0-beta.9999" });
  await store.settings.put("runner.run_isolation.v1.i-open", "uid");
  await store.settings.put("runner.login_egress.v1.i-open", "held");
  const start = () => api("POST", "/agents/coder/runs", { input: { content: "hi" }, model_access: CHATGPT });
  const providers = async () => (await api("GET", "/capabilities")).body.features.model_login_providers;
  const refused = await start();
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.details, { reason: "model_login_egress", field: "model_access" });
  assert.match(refused.body.error.message, /has not said that it holds it \(open\)/);
  assert.deepEqual((await api("GET", "/agents/coder/runs")).body.runs, []);
  assert.deepEqual(await providers(), ["claude"]);
  await store.settings.put("runner.login_egress_chatgpt.v1.i-open", "held");
  assert.deepEqual(await providers(), ["claude", "chatgpt"]);
  assert.equal((await start()).status, 202);
});

test("over HTTP: a start is 503 while a runner has not said it holds the network, and nothing is written", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_LOGIN_EGRESS: "required" });
  const { api, store } = await serve(t, { runner: false, launchHook: { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() } });
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "claude-agent", model: "anthropic/claude-sonnet-5-5" }))).status, 201);
  await store.runners.put({ runner: "open", incarnation: "i-open", refused: null, slots: 1, version: "0.1.0-beta.9999" });
  const start = () => api("POST", "/agents/coder/runs", { input: { content: "hi" }, model_access: ACCESS });
  const refused = await start();
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.details, { reason: "model_login_egress", field: "model_access" });
  assert.match(refused.body.error.message, /has not said that it holds it \(open\)/);
  assert.deepEqual((await api("GET", "/agents/coder/runs")).body.runs, []);
  // Once it has, the start is checked as any other (this test's server refuses it for its one user).
  await store.settings.put("runner.login_egress.v1.i-open", "held");
  assert.equal((await start()).status, 422);
});

const real = process.env.AGENTRUN_SCRIPT_JAIL_PATH;
test("the real jail holds each login's network here", { skip: !real && "AGENTRUN_SCRIPT_JAIL_PATH names no jail" }, async () => {
  for (const provider of ["claude", "chatgpt"]) assert.equal(await loginEgressProblem({ AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SCRIPT_JAIL_PATH: real }, undefined, provider), undefined, provider);
});

/** The jail's own start: setpriv, a moment before it becomes the jail, already holds Codex's whole command line. Only that
 *  exact form: a Codex that setpriv starts without the jail counts as one outside it. */
const startsJail = (argv, jail) => argv[0].endsWith("/setpriv") && ["--no-new-privs", "--", jail, "pane", "--network-only"].every((word, i) => argv[i + 1] === word);

/** Codex's app-servers on this machine whose config is under `folder`, each as the command lines from it up to the first
 *  that is no copy of it. A child Codex has just forked is one until it starts its own program. */
function appServers(folder) {
  const read = (pid, file) => { try { return readFileSync(`/proc/${pid}/${file}`, "utf8"); } catch { return ""; } };
  const line = (pid) => read(pid, "cmdline");
  const isServer = (pid, argv) => argv[0] !== real && !startsJail(argv, real) && argv.includes("app-server") && read(pid, "environ").includes(folder);
  const parentOf = (pid) => { const stat = read(pid, "stat"); return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]; };
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
    const own = line(pid); // Read once: a forked child may start its own program at any moment.
    if (!isServer(pid, own.split("\0"))) return [];
    const chain = [own];
    for (let up = parentOf(pid); up; up = parentOf(up)) {
      chain.push(line(up));
      if (chain.at(-1) !== own || !isServer(up, own.split("\0"))) return [chain.map((one) => one.split("\0"))];
    }
    return []; // It ended while it was read.
  });
}

test("only setpriv's start of the jail is left out of the look for Codex: one that setpriv starts without the jail is seen", { skip: !real && !existsSync("/usr/bin/setpriv") && "no setpriv here", timeout: 30_000 }, async (t) => {
  const jail = "/opt/jail";
  const line = (...words) => ["/usr/bin/setpriv", "--no-new-privs", "--", ...words, "/opt/codex", "app-server", "--stdio", ""];
  assert.equal(startsJail(line(jail, "pane", "--network-only", "--connect", "1", "--"), jail), true);
  for (const words of [[], ["/usr/bin/env"], ["/usr/bin/env", jail, "pane", "--network-only"], ["/tmp/jail", "pane", "--network-only"], [jail, "pane"], [jail, "script", "--network-only"]]) {
    assert.equal(startsJail(line(...words), jail), false, words.join(" "));
  }
  // The same as a process: a stand-in with Codex's words, started by setpriv and no jail.
  const folder = mkdtempSync(join(tmpdir(), "no-jail-"));
  const child = spawn("/usr/bin/setpriv", ["--no-new-privs", "--", "/bin/sh", "-c", "read line; :", "codex", "app-server"], { env: { PATH: process.env.PATH, CODEX_HOME: folder }, stdio: ["pipe", "ignore", "ignore"] });
  t.after(() => { child.kill("SIGKILL"); rmSync(folder, { recursive: true, force: true }); });
  await once(child, "spawn");
  let seen = [];
  for (const until = Date.now() + 10_000; !seen.length && Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 20))) seen = appServers(folder);
  assert.ok(seen.length > 0, "it is seen");
  assert.notEqual(seen[0].at(-1)[1], "pane", JSON.stringify(seen[0]));
});

const noHeldCodex = (!real && "AGENTRUN_SCRIPT_JAIL_PATH names no jail") || (!findCodex() && "no pinned Codex here");
test("a run on its host's ChatGPT login and its follow-up complete under AGENTRUN_LOGIN_EGRESS=required, the pinned Codex in the jail on its one port, the login's token on each request", { skip: noHeldCodex, timeout: 180_000 }, async (t) => {
  const { start, end, say, openai, runnerData, lines } = await chatgptServer(t, { pinned: true, env: { AGENTRUN_LOGIN_EGRESS: "required" }, openai: { replies: [{ text: "Forty-two.", afterMs: 1_500 }] } });
  const seen = [];
  const look = setInterval(() => seen.push(...appServers(runnerData)), 100);
  t.after(() => clearInterval(look));
  const runId = await start("conn-ok");
  const first = await end(runId);
  assert.equal(first.view.status, "completed", `${JSON.stringify(first.view.error)}\n${lines.join("\n")}`);
  const second = await say(runId, { content: "And again?" });
  clearInterval(look);
  assert.equal(second.view.status, "completed", JSON.stringify(second.view.error));
  assert.deepEqual(openai.tokens(), ["a", "a"]);
  assert.match(JSON.stringify(openai.requests[1].body.input), /Do the task\./);
  assert.ok(seen.length > 0, "positive control: Codex was seen");
  for (const chain of seen) {
    const parent = chain.at(-1);
    assert.deepEqual(parent.slice(0, 3), [real, "pane", "--network-only"], JSON.stringify(chain));
    assert.equal(parent.filter((flag) => flag === "--connect").length, 1);
  }
});

// OpenCode's network in the real jail (opencode-egress.test.mjs), in the CI job that builds the jail and runs this file.
if (real) await import("./opencode-egress.test.mjs");
