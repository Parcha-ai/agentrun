// AGENTRUN_LOGIN_EGRESS (runner/login-egress.ts): a run on a model login its host supplies runs its CLI only where its
// network can be held: a Claude CLI's to Anthropic, Codex's to the run's own model proxy, OpenCode's to that proxy and the
// run's tools. A runner that can't hold it refuses the run at its claim and says so on the store; the server then refuses
// the start and leaves the login out of its features. Made-up runners and a stand-in jail; the held CLIs themselves are
// login-egress.test.mjs of run-adapters-claude-agent and run-adapters-codex (OpenCode's is opencode-egress.test.mjs), and a run of each
// host-model-login.test.mjs, host-chatgpt-login.test.mjs and host-opencode-login.test.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { findOpenCode } from "../dist/harness-opencode/binary.js";
import { absent, chatgptServer, filesText, openCodeServer, storeText } from "./host-login-support.mjs";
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
const OPENCODE = { ...ACCESS, provider: "opencode" };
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
/** A jail of a build before it could hold a later CLI: it doesn't know `flag`, and holds what needs none. Without
 *  `--hold-stops` it holds a Claude CLI alone; without `--serve`, Codex too. */
function earlierJail(dir, flag = "--hold-stops") {
  const jail = join(dir, `jail-earlier${flag}`);
  writeFileSync(jail, `#!/bin/sh\ncase "$*" in *${flag}*) echo "agentrun-jail: usage: pane" >&2; exit 126 ;; esac\necho "${HELD}" >&2\n`, { mode: 0o755 });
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

/** The logins whose CLI a jail may not hold though it holds a Claude CLI: each with its harness, a model of it, the flag a
 *  jail of an earlier build lacks, and the words of a refusal. */
const HELD_APART = [
  { login: "ChatGPT", access: CHATGPT, cli: "Codex", harness: "codex", model: { provider: "chatgpt", modelId: "gpt-6.1-sol" }, flag: "--hold-stops", words: /its Codex only where its network is held to the run's own model proxy alone/ },
  { login: "OpenCode Go", access: OPENCODE, cli: "OpenCode", harness: "opencode", model: { provider: "opencode-go", modelId: "glm-5.3" }, flag: "--serve", words: /its OpenCode only where its network is held to the run's own model proxy and tools alone/ },
];
for (const { login, access, cli, harness, model, flag, words } of HELD_APART) test(`a claim of a run on its host's ${login} login is taken where the jail holds ${cli}, and refused where it can't, by the runner's setting or the run's own, even with a jail that holds a Claude CLI`, async (t) => {
  const { dir, store } = await storeOn(t);
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  const launch = { input: { content: "Do the task." }, title: "t", place: { mode: "runner" }, harness, model, modelAccess: modelAccessOf(access) };
  const runs = { ...store.runs, launch: async () => ({ body: launchBody(launch), sealed: null }) };
  const claim = (env, what = launch) => staysInRunner({ store: { ...store, runs }, sealKey: Buffer.alloc(32, 9), env: { ...env, AGENTRUN_SERVE_HARNESSES: harness }, data: dir }, harness, what, "run", { kind: "uid", helper: "/nonexistent/agentrun-runas", first: 0, slots: 1 });
  const kept = { ...launch, modelAccess: { ...launch.modelAccess, egress: "required" } };
  const earlier = earlierJail(dir, flag);
  assert.equal(await loginEgressProblem({ AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SCRIPT_JAIL_PATH: earlier }), undefined, "it holds a Claude CLI");
  for (const [jail, why] of [[NO_JAIL, /no jail at/], [standInJail(dir, REFUSED, 126), /Landlock is below ABI 4/], [earlier, /can't hold its network/]]) {
    const refused = (error) => error.name === "ClaimRefused" && error.failure === "refused" && words.test(error.message) && why.test(error.message) && !/Claude|Anthropic/.test(error.message);
    await assert.rejects(claim({ AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SCRIPT_JAIL_PATH: jail }), refused);
    await assert.rejects(claim({ AGENTRUN_SCRIPT_JAIL_PATH: jail }, kept), refused);
    assert.equal((await claim({ AGENTRUN_SCRIPT_JAIL_PATH: jail })).stays, false, "with the setting off it is claimed");
  }
  const holds = standInJail(dir, HELD, 0);
  assert.equal((await claim({ AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SCRIPT_JAIL_PATH: holds })).stays, false);
  assert.equal((await claim({ AGENTRUN_SCRIPT_JAIL_PATH: holds }, kept)).stays, false);
});

for (const { login, access, cli, flag } of HELD_APART) test(`a server takes a start on its host's ${login} login once each runner said its jail holds ${cli}, and none while one said it can't`, async (t) => {
  const { dir, store: { runners, settings } } = await storeOn(t);
  const on = { AGENTRUN_LOGIN_EGRESS: "required" };
  const why = (env, provider = access.provider) => loginEgressUnkept(runners, settings, env, provider);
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
  const cannot = said("cannot", earlierJail(dir, flag));
  await settled({}, /can't hold its network \(cannot;/);
  await settled(on, undefined, "claude");
  await cannot.close();
  await settled({}, undefined);
  await holds.close();
  assert.deepEqual(await settings.all({ prefix: `runner.login_egress_${access.provider}.` }), [], "a runner's word goes with it");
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

test("over HTTP: an OpenCode Go login's start is 503, and its provider is left out of model_login_providers, until the runner said it holds OpenCode; a server that doesn't offer OpenCode never names it", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SERVE_HARNESSES: "claude-agent,codex,opencode" });
  const hook = { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() };
  const holding = async (serves) => {
    const made = await serve(t, { runner: false, runnerApart: true, launchHook: hook });
    await made.store.runners.put({ runner: "open", incarnation: "i-open", refused: null, slots: 1, version: "0.1.0-beta.9999" });
    await made.store.settings.put("runner.run_isolation.v1.i-open", "uid");
    for (const key of ["login_egress", "login_egress_chatgpt", ...serves]) await made.store.settings.put(`runner.${key}.v1.i-open`, "held");
    return { ...made, providers: async () => (await made.api("GET", "/capabilities")).body.features.model_login_providers };
  };
  const { api, store, providers } = await holding([]);
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "opencode", model: "opencode-go/glm-5.3" }))).status, 201);
  const start = () => api("POST", "/agents/coder/runs", { input: { content: "hi" }, model_access: OPENCODE });
  const refused = await start();
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.details, { reason: "model_login_egress", field: "model_access" });
  assert.match(refused.body.error.message, /has not said that it holds it \(open\)/);
  assert.deepEqual((await api("GET", "/agents/coder/runs")).body.runs, []);
  assert.deepEqual(await providers(), ["claude", "chatgpt"]);
  await store.settings.put("runner.login_egress_opencode.v1.i-open", "held");
  assert.deepEqual(await providers(), ["claude", "chatgpt", "opencode"]);
  assert.equal((await start()).status, 202);
  // A server that serves others offers OpenCode only where its operator names it: with a runner that holds it, still not.
  delete process.env.AGENTRUN_SERVE_HARNESSES;
  assert.deepEqual(await (await holding(["login_egress_opencode"])).providers(), ["claude", "chatgpt"]);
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
  for (const provider of ["claude", "chatgpt", "opencode"]) assert.equal(await loginEgressProblem({ AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SCRIPT_JAIL_PATH: real }, undefined, provider), undefined, provider);
});

/** The jail's own start: setpriv, a moment before it becomes the jail, already holds the CLI's whole command line. Only that
 *  exact form: a CLI that setpriv starts without the jail counts as one outside it. */
const startsJail = (argv, jail) => argv[0].endsWith("/setpriv") && ["--no-new-privs", "--", jail, "pane", "--network-only"].every((word, i) => argv[i + 1] === word);

/** Each process appServers read, by its number and start, with the parent it had. */
const parents = new Map();

/** The CLIs on this machine whose environment names `folder`, each as the command lines from it up to the first that is no
 *  copy of it: Codex's app-servers, or those `isCli` says of a command line. A child one has just forked is one until it
 *  starts its own program. A process gets another parent only as its own ends, so one that outlives its parent for a moment
 *  is read under the parent it was seen with; one never seen with another is read under the one it has. */
function appServers(folder, isCli = (argv) => argv.includes("app-server")) {
  const read = (pid, file) => { try { return readFileSync(`/proc/${pid}/${file}`, "utf8"); } catch { return ""; } };
  const isServer = (pid, argv) => argv[0] !== real && !startsJail(argv, real) && isCli(argv) && read(pid, "environ").includes(folder);
  const stat = (pid) => { const text = read(pid, "stat"); const fields = text.slice(text.lastIndexOf(")") + 2).split(" "); return { up: fields[1], started: fields[19] }; };
  // Its command line is read once: a forked child may start its own program at any moment.
  const processOf = (pid) => { const line = read(pid, "cmdline"); const server = isServer(pid, line.split("\0")); return { pid, line, server, started: server ? stat(pid).started : undefined }; };
  const parentOf = ({ pid, started }) => {
    const key = `${pid} ${started}`;
    const [before, now] = [parents.get(key), stat(pid)];
    if (now.started !== started || !now.up || (before && before.pid !== now.up)) return before;
    const parent = processOf(now.up);
    if (!parent.line) return before ?? parent;
    parents.set(key, parent);
    return parent;
  };
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
    const own = processOf(pid);
    if (!own.server) return [];
    const chain = [own.line];
    for (let up = parentOf(own); up; up = parentOf(up)) {
      chain.push(up.line);
      if (up.line !== own.line || !up.server) return [chain.map((one) => one.split("\0"))];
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

test("a CLI that outlives its parent is read under the parent it was seen with; one first seen after that, under the one it has", { skip: !existsSync("/proc/self/stat") && "no /proc here", timeout: 60_000 }, async (t) => {
  /** A stand-in with Codex's words, its number told by the parent that started it in the background. */
  const standIn = async () => {
    const folder = mkdtempSync(join(tmpdir(), "outlives-"));
    const parent = spawn("/bin/sh", ["-c", `/bin/sh -c 'while [ -e "$CODEX_HOME" ]; do sleep 0.1; done; :' codex app-server & echo $!; wait; :`, "its-parent"], { env: { PATH: process.env.PATH, CODEX_HOME: folder }, stdio: ["ignore", "pipe", "ignore"] });
    t.after(() => { parent.kill("SIGKILL"); rmSync(folder, { recursive: true, force: true }); });
    const pid = String((await once(parent.stdout, "data"))[0]).trim();
    const endParent = async () => { const ended = once(parent, "exit"); parent.kill("SIGKILL"); await ended; };
    const seen = async () => {
      for (const until = Date.now() + 10_000; Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 20))) {
        const chains = appServers(folder).filter((chain) => chain[0].includes("codex"));
        if (chains.length > 0) return chains[0].at(-1);
      }
      assert.fail(`the stand-in ${pid} is seen`);
    };
    return { endParent, seen };
  };
  const [known, unknown] = [await standIn(), await standIn()];
  const parent = await known.seen();
  assert.ok(parent.includes("its-parent"), JSON.stringify(parent));
  await Promise.all([known.endParent(), unknown.endParent()]);
  assert.deepEqual(await known.seen(), parent);
  assert.ok(!(await unknown.seen()).includes("its-parent"), "nothing is said of a parent nobody saw");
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

/** Each `opencode --version` a process this one started is running: a run's own process, never this server's startup check,
 *  which is this process's own child. Its environment names no folder of the runner's, so appServers can't see it. */
function versionStarts() {
  const read = (pid, file) => { try { return readFileSync(`/proc/${pid}/${file}`, "utf8"); } catch { return ""; } };
  const parentOf = (pid) => { const stat = read(pid, "stat"); return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]; };
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
    const argv = read(pid, "cmdline").split("\0");
    if (!argv[0].endsWith("/opencode") || argv[1] !== "--version") return [];
    let up = parentOf(pid);
    if (up === String(process.pid)) return [];
    while (up && up !== "0" && up !== String(process.pid)) up = parentOf(up);
    return up === String(process.pid) ? [argv] : [];
  });
}

const noHeldOpenCode = (!real && "AGENTRUN_SCRIPT_JAIL_PATH names no jail") || (process.arch !== "x64" && "OpenCode's sha256 is pinned for x64 alone") || (!findOpenCode() && "no pinned OpenCode here");
test("a run on its host's OpenCode Go login and its follow-up complete under AGENTRUN_LOGIN_EGRESS=required, the pinned OpenCode never outside the jail, and the key in nothing but the requests to Go", { skip: noHeldOpenCode, timeout: 180_000 }, async (t) => {
  const { start, end, say, go, markers, data, runnerData, rows, lines, handed, close } = await openCodeServer(t, { pinned: true, env: { AGENTRUN_LOGIN_EGRESS: "required" }, go: { replies: [{ text: "Forty-two.", afterMs: 1_500 }] } });
  const [seen, versions] = [[], []];
  const look = setInterval(() => {
    seen.push(...appServers(runnerData, (argv) => /\/opencode$/.test(argv[0])));
    versions.push(...versionStarts());
  }, 25);
  t.after(() => clearInterval(look));
  const asked = spawn("/bin/sh", ["-c", '"$0" --version; :', findOpenCode().path], { stdio: "ignore" });
  await once(asked, "exit");
  assert.ok(versions.splice(0).length > 0, "positive control: a child's look at its version is seen");
  const runId = await start("conn-ok");
  const first = await end(runId);
  assert.equal(first.view.status, "completed", `${JSON.stringify(first.view.error)}\n${lines.join("\n")}`);
  const second = await say(runId, { content: "And again?" });
  clearInterval(look);
  assert.equal(second.view.status, "completed", JSON.stringify(second.view.error));
  assert.ok(go.requests.length >= 2 && go.tokens().every((token) => token === "a"), JSON.stringify(go.tokens()));
  assert.match(JSON.stringify(go.requests.at(-1).body.input), /Do the task\..*And again\?/s);
  assert.deepEqual(versions, [], "neither claim started it for its version");
  assert.ok(seen.length > 0, "positive control: OpenCode was seen");
  for (const chain of seen) {
    const parent = chain.at(-1);
    assert.deepEqual(parent.slice(0, 3), [real, "pane", "--network-only"], JSON.stringify(chain));
    assert.ok(parent.includes("--serve"), JSON.stringify(parent));
  }
  const tokens = [markers.a, markers.b];
  for (const [what, text] of [["a read of the run", JSON.stringify([first, second])], ["OpenCode's command line", JSON.stringify(seen)], ["what the runner handed the run's process", handed()], ["a relay row", rows.join("\n")], ["the store", storeText(data)]]) absent(text, what, tokens);
  await close();
  absent(lines.join("\n"), "the runner's or the run's log", tokens);
  const files = filesText(runnerData);
  assert.match(files, /Do the task\./, "positive control: the run's conversation is among the files read");
  absent(files, "the runner's folder, the pinned OpenCode's own files among them", tokens);
});

// OpenCode's network in the real jail (opencode-egress.test.mjs), in the CI job that builds the jail and runs this file.
if (real) await import("./opencode-egress.test.mjs");
