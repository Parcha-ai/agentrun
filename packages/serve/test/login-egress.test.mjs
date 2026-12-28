// AGENTRUN_LOGIN_EGRESS (runner/login-egress.ts): a run on a model login its host supplies runs its Claude CLI only where
// its network can be held to Anthropic. A runner that can't hold it refuses the run at its claim and says so on the store;
// the server then refuses the start and says features.model_login false. Made-up runners and a stand-in jail; the held
// CLI itself is run-adapters-claude-agent/test/login-egress.test.mjs, and a run of it host-model-login.test.mjs. No jail
// holds Codex's network yet: a ChatGPT login's run is refused wherever the setting asks for one, whatever jail is there.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
const UNHELD = /no runner can hold the network of a run's Codex yet/;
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

test("a claim of a run on its host's ChatGPT login is refused where its network must be held, by the runner's setting or the run's own, even with a jail that holds a Claude CLI's", async (t) => {
  const { dir, store } = await storeOn(t);
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  const launch = { input: { content: "Do the task." }, title: "t", place: { mode: "runner" }, harness: "codex", model: { provider: "chatgpt", modelId: "gpt-6.1-sol" }, modelAccess: modelAccessOf(CHATGPT) };
  const runs = { ...store.runs, launch: async () => ({ body: launchBody(launch), sealed: null }) };
  const claim = (env, what = launch) => staysInRunner({ store: { ...store, runs }, sealKey: Buffer.alloc(32, 9), env: { ...env, AGENTRUN_SCRIPT_JAIL_PATH: standInJail(dir, HELD, 0) }, data: dir }, "codex", what, "run", { kind: "uid", helper: "/nonexistent/agentrun-runas", first: 0, slots: 1 });
  const unheld = (error) => error.name === "ClaimRefused" && error.failure === "refused" && UNHELD.test(error.message) && !/Claude|Anthropic/.test(error.message);
  await assert.rejects(claim({ AGENTRUN_LOGIN_EGRESS: "required" }), unheld);
  await assert.rejects(claim({}, { ...launch, modelAccess: { ...launch.modelAccess, egress: "required" } }), unheld);
  assert.equal((await claim({})).stays, false, "positive control: with the setting off it is claimed");
});

test("a server takes no start on a ChatGPT login while it, or a runner that claims, is set to hold a login's network", async (t) => {
  const { dir, store: { runners, settings } } = await storeOn(t);
  const why = (env) => loginEgressUnkept(runners, settings, env, "chatgpt");
  assert.match(await why({ AGENTRUN_LOGIN_EGRESS: "required" }), UNHELD);
  assert.equal(await why({}), undefined);
  await runners.put({ runner: "plain", incarnation: "i-plain", refused: null, version: RUNNER_VERSION, slots: 1 });
  assert.equal(await why({}), undefined, "a runner with the setting off runs it");
  const holds = keepPresence(runners, "holds", null, { settings, env: { AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SCRIPT_JAIL_PATH: standInJail(dir, HELD, 0) }, renewMs: 50 });
  t.after(() => holds.close());
  for (const end = Date.now() + 10_000; !UNHELD.test(await why({}) ?? "") && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(await why({}), /a runner here is set to hold it \(holds\)/);
  assert.equal(await loginEgressUnkept(runners, settings, {}), undefined, "a Claude login's start is taken there");
});

test("over HTTP: a server set to hold a login's network answers a ChatGPT login's start 503 and leaves it out of model_login_providers", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_LOGIN_EGRESS: "required" });
  const { api } = await serve(t, { runner: false, runnerApart: true, launchHook: { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() } });
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "codex", model: "chatgpt/gpt-6.1-sol" }))).status, 201);
  const refused = await api("POST", "/agents/coder/runs", { input: { content: "hi" }, model_access: CHATGPT });
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.details, { reason: "model_login_egress", field: "model_access" });
  assert.match(refused.body.error.message, UNHELD);
  assert.deepEqual((await api("GET", "/agents/coder/runs")).body.runs, []);
  assert.deepEqual((await api("GET", "/capabilities")).body.features.model_login_providers, ["claude"]);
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
test("the real jail holds a network here", { skip: !real && "AGENTRUN_SCRIPT_JAIL_PATH names no jail" }, async () => {
  assert.equal(await loginEgressProblem({ AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SCRIPT_JAIL_PATH: real }), undefined);
});
