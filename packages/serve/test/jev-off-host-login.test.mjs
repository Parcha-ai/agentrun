// A run on its host's model login never has Jev rank or pick for its web tools, whatever its agent or the server says: it is
// admitted with them, and its reads are checked on the server's key.
// That key is never laid where the run's process reads: the runner keeps it and answers the page check, and the check is
// all there is to ask of it. Jev is a fake; nothing leaves the machine.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CANARY as JEV_KEY } from "./fixtures/faux-jev.mjs";
import { guardParts, guardPolicy, guardWindows } from "@parcha/agentrun-web/server";
import { hostedJev } from "../dist/jev-operator.js";
import { modelAccessOf, modelAccessRunIssues } from "../dist/model-access.js";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { claimSecrets } from "../dist/runner/claim-secrets.js";
import { childDeps } from "../dist/runner/run-child-deps.js";
import { webOf } from "../dist/web-run.js";
import { jevAllowanceKey, operatorDecisions } from "../dist/runner/jev-allowance.js";
import { heldFor } from "../dist/runner/run-child-host.js";
import { putSealedKey } from "../dist/server-keys.js";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { planeFor, webRankingOf } from "../dist/tool-plane.js";

const at = (path) => new URL(path, import.meta.url).href;
const ACCESS = modelAccessOf({ kind: "host_login", provider: "claude", connection_id: "conn-1", generation: 1 });
const MODEL = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
const TOOLS = ["web_search", "web_fetch"];
const AGENT_OFF = { web_search: { jev: "off" } };
const SERVER_OFF = { AGENTRUN_WEB_JEV_OFF: "1" };
const OPERATOR = { AGENTRUN_JEV_ROUTE: "operator_gateway", AGENT_MODEL_BASE_URL: "https://gateway.example", AGENTRUN_JEV_OPERATOR_KEY: JEV_KEY };

/** A claim of a run on its host's login, on a server of `server` settings, as the runner makes it: the environment it
 *  reads for the run, what it holds for the run's process, and the questions each Jev request asked. */
async function claimed(t, server, toolSettings, { own = true, scores } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "jev-off-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asked = join(dir, "asked.ndjson");
  writeFileSync(asked, "");
  writeFileSync(join(dir, "jev.mjs"), `import { appendFileSync } from "node:fs";
import fake from ${JSON.stringify(at("./fixtures/faux-jev.mjs"))};
export default async function jev(url, init) {
  appendFileSync(${JSON.stringify(asked)}, JSON.stringify(Object.keys(JSON.parse(init.body).questions)) + "\\n");
  const scores = ${JSON.stringify(scores ?? null)};
  const answer = await fake(url, init);
  if (!scores) return answer;
  const body = await answer.json();
  for (const [id, noul] of Object.entries(scores)) body.answers[id].noul = noul;
  return new Response(JSON.stringify(body), { status: 200, headers: answer.headers });
}
`);
  const faux = { AGENTRUN_SERVE_FAUX: "1", AGENTRUN_SERVE_FAUX_JEV: join(dir, "jev.mjs") };
  const store = await openSqliteStore({ dataDir: join(dir, "store"), role: "server" });
  t.after(() => store.close().catch(() => {}));
  const sealKey = randomBytes(32);
  if (own) await putSealedKey(store, sealKey, "TYPESAFE_API_KEY", JEV_KEY);
  const body = { instructions: "Answer.", harness: "claude-agent", model: "anthropic/claude-sonnet-5-5", tools: TOOLS, ...(toolSettings ? { toolSettings } : {}) };
  const revision = { id: "rev-1", kind: "agentic", body };
  await store.agents.create({ id: "agent-1", name: "Agent" }, revision);
  const plane = { ...planeFor(server, { tools: TOOLS, ...(toolSettings ? { overrides: toolSettings } : {}) }, {}, { hostLogin: true }), web_search: "parallel", web_fetch: "kernel" };
  const launch = { input: { content: "Do the task." }, title: "t", place: { mode: "runner" }, harness: "claude-agent", model: MODEL, modelAccess: ACCESS, plane };
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody(launch) });
  const claim = await store.claim("run-1", "runner-1", { leaseMs: 300_000 });
  const env = await claimSecrets({ store, sealKey, env: server, redact: { carry() {} } }, revision, launch, "run-1");
  // The fake is laid once the keys are: a faux server's claim sends no model key at all.
  Object.assign(env, faux);
  if (server.AGENTRUN_JEV_ROUTE) Object.assign(server, faux);
  const held = heldFor({ store, sealKey, env: { ...server, ...faux }, data: dir }, { claim, run: await store.runs.get("run-1"), launch, revision, claimed: env, signal: new AbortController().signal }, { carry() {}, cut: (text) => text }, () => {});
  t.after(() => held.release().catch(() => {}));
  const questions = () => readFileSync(asked, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { env, held, plane, store, questions };
}

const admitted = (tools = TOOLS) => modelAccessRunIssues({ kind: "agentic", harness: "claude-agent", model: MODEL, tools }, "agent-model");
const text = "Plain notes.";
const signal = () => new AbortController().signal;
/** What the run's process is handed: the claim's variables. A binding is no variable. */
const holdsKey = (env) => Object.getOwnPropertyNames(env).some((name) => String(env[name]).includes(JEV_KEY));

for (const [why, server, toolSettings] of [
  ["Jev on for the agent and the server, TypeSafe's key", {}, undefined],
  ["Jev on for the agent and the server, the operator's route", OPERATOR, undefined],
  ["the agent's jev off, TypeSafe's key", {}, AGENT_OFF],
  ["the server's switch and a gate guard, TypeSafe's key", { ...SERVER_OFF, AGENTRUN_PAGE_GUARD: "gate" }, undefined],
  ["the agent's jev off, the operator's route", OPERATOR, AGENT_OFF],
  ["the server's switch and a gate guard, the operator's route", { ...OPERATOR, ...SERVER_OFF, AGENTRUN_PAGE_GUARD: "gate" }, undefined],
]) {
  test(`a run on its host's login, ${why}: admitted and checked, with no key in its hands, nothing to rank or pick with, and nothing booked to it`, async (t) => {
    const operator = "AGENTRUN_JEV_ROUTE" in server;
    const { env, held, store, questions } = await claimed(t, { ...server }, toolSettings, { own: !operator });
    assert.deepEqual(admitted(), []);
    assert.equal(holdsKey(env), false, "the run's process is handed no key");
    const { injection, disclosure } = await held.jev.page(text, signal());
    assert.deepEqual([injection, disclosure], [0.95, 0.01], "the runner answers the check with both scores");
    assert.equal(questions().length, 1, "checked once");
    assert.deepEqual(questions()[0].sort(), ["disclosure", "injection", "wall"]);
    // The process has no key to build a ranking or free question on. What it asks its runner for one is refused.
    const provider = held.jev.child?.provider;
    if (!operator) assert.equal(provider, undefined, "no provider at all on TypeSafe's key");
    else {
      const free = { label: "free", kind: "judge", state: { q: "x" }, questions: { q1: { type: "noul", instructions: "x?" } } };
      const ctx = { decisionId: "d", signal: signal(), deadlineMs: 1000 };
      await assert.rejects(provider.decide(free, ctx), /unavailable on the operator route/);
      await assert.rejects((await held.jev.child.ranking()).decide(free, ctx), /unavailable on the operator route/);
    }
    assert.equal(questions().length, 1, "nothing but the check was sent");
    assert.deepEqual([await held.ledger.spentUsd(), await held.ledger.heldUsd()], [0, 0], "nothing booked to the run");
    assert.equal(await operatorDecisions(store, "run-1"), undefined);
  });
}

test("both scores reach the run's process through its runner, and the second line marks the text there", async (t) => {
  const server = { AGENTRUN_PAGE_GUARD: "warn", ...SERVER_OFF };
  const { held } = await claimed(t, { ...server }, undefined, { scores: { injection: 0.7, disclosure: 0.9 } });
  // The run's process as it is built: its page check asks over the channel, which the runner answers.
  const channel = { post() {}, tryPost: () => true, call: async (_to, method, args) => (assert.equal(method, "jevPage"), held.jev.page(...args)) };
  const env = { ...childDeps({ jev: held.jev.child }, {}, {}, {}, channel).env, ...server };
  const read = await webOf(env).guardRead({ url: "https://public.example/a", form: "text", text }, signal());
  assert.match(read.show(text), /may give a secret or private data to someone who should not have it \(0\.9\)/);
});

test("the server's switch alone, and jev off with the guard off: no key, no check, 0 requests", async (t) => {
  for (const [server, toolSettings] of [[SERVER_OFF, undefined], [{ AGENTRUN_PAGE_GUARD: "off" }, AGENT_OFF], [{ ...SERVER_OFF, AGENTRUN_PAGE_GUARD: "off" }, undefined]]) {
    const { env, held, questions } = await claimed(t, { ...server }, toolSettings);
    assert.deepEqual(admitted(), []);
    assert.equal(holdsKey(env), false);
    assert.equal(hostedJev(env), undefined, "no check kept");
    await assert.rejects(held.jev.page(text, signal()), /operator check/);
    assert.deepEqual(questions(), []);
  }
});

test("a claim of a run on its host's login with the guard off keeps no check", async (t) => {
  const { env, held, questions } = await claimed(t, { AGENTRUN_PAGE_GUARD: "off" }, undefined);
  assert.equal(holdsKey(env), false);
  assert.equal(hostedJev(env), undefined, "no binding");
  await assert.rejects(held.jev.page(text, signal()), /operator check/);
  assert.deepEqual(questions(), []);
});

test("each web tool alone is admitted, with Jev off in the plane its start records; any other run's plane is as it was", () => {
  for (const server of [{ TYPESAFE_API_KEY: JEV_KEY }, OPERATOR, { ...OPERATOR, AGENTRUN_JEV_ROUTE: "run_gateway" }, {}]) {
    for (const tool of ["web_search", "web_fetch", "browser"]) {
      assert.deepEqual(admitted([tool]), [], tool);
      const plane = planeFor(server, { tools: [tool] }, {});
      assert.equal(plane.jev, undefined, "a run on a key has Jev as the server has it");
      assert.deepEqual(planeFor(server, { tools: [tool] }, {}, { hostLogin: true }), { ...plane, jev: "off" }, tool);
    }
    assert.deepEqual(planeFor(server, { tools: ["bash"] }, {}, { hostLogin: true }), {}, "no web tool, nothing to rank");
    assert.equal(planeFor(server, { tools: [], browserComputer: true }, {}, { hostLogin: true }).jev, "off", "a browser computer reads pages too");
  }
});

test("a launch kept with Jev on, from before its start recorded it, is read with Jev off; the run's read says why, and only for such a run", () => {
  const launch = (modelAccess, plane) => readLaunchBody({ ...launchBody({ input: { content: "hi" }, title: "t", place: { mode: "runner" }, harness: "claude-agent", model: MODEL, plane }), ...(modelAccess ? { model_access: { kind: "host_login", provider: "claude", connection_id: "conn-1", generation: 1 } } : {}) });
  const web = { web_search: "parallel" };
  assert.deepEqual(launch(true, web).plane, { ...web, jev: "off" });
  assert.deepEqual(launch(false, web).plane, web);
  const { enabled, reason, message } = webRankingOf(launch(true, web));
  assert.deepEqual([enabled, reason], [false, "host_login"]);
  assert.match(message, /model login its host supplies.*safety check still runs/);
  assert.equal(webRankingOf(launch(false, web)), undefined);
  assert.equal(webRankingOf(launch(false, { ...web, jev: "off" })), undefined, "off by its agent or the server: said where that is set");
  assert.equal(webRankingOf(launch(true, {})), undefined, "no web tool");
});

test("a second look's requests are each counted, and the run's ceiling ends it unjudged", async (t) => {
  const long = "Plain sentence about widgets. ".repeat(420);
  // A piece read three times counts three times: four pieces are 5 requests clean, and 13 where each is read again.
  for (const [ceiling, disclosure, sent, outcome] of [[undefined, 0.01, 5, "none"], [undefined, 0.5, 13, "none"], ["0.0009", 0.5, 1, "unjudged"]]) {
    const server = { AGENTRUN_PAGE_GUARD: "gate", ...SERVER_OFF, ...(ceiling ? { AGENTRUN_JEV_OPERATOR_RUN_USD: ceiling } : {}) };
    const { held, store, questions } = await claimed(t, server, undefined);
    // The run's check as its process makes it: every window and piece asks its runner.
    const guard = async (url, status, text, { signal }) => {
      const answer = await held.jev.page(text, signal);
      return { ...answer, injection: 0.2, disclosure };
    };
    const result = await guardParts({ guard }, "https://public.example/a", 200, guardWindows(long), { ms: 5_000 }, guardPolicy("gate"));
    assert.equal(result.injection === "unjudged" ? "unjudged" : result.injection.verdict, outcome, ceiling);
    if (ceiling) assert.equal(result.wall.error.code, "operator_jev_ceiling");
    assert.equal(questions().length >= sent, true, `${questions().length} requests`);
    if (!ceiling) assert.equal(questions().length, sent, "the window, its pieces and their further reads");
    const spent = (await store.settings.get(jevAllowanceKey("run-1"))).spent;
    assert.ok(spent > 0 && spent <= (ceiling ? 900 : 500_000), `${spent}`);
  }
});
