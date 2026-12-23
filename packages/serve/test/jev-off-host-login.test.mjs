// A run on its host's model login, with Jev's ranking off, is admitted and its reads are checked on the server's key.
// That key is never laid where the run's process reads: the runner keeps it and answers the page check, and the check is
// all there is to ask of it. Jev is a fake; nothing leaves the machine.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CANARY as JEV_KEY } from "./fixtures/faux-jev.mjs";
import { webModelSpends } from "../dist/decisions.js";
import { hostedJev } from "../dist/jev-operator.js";
import { modelAccessOf, modelAccessRunIssues } from "../dist/model-access.js";
import { launchBody } from "../dist/run-launch.js";
import { claimSecrets } from "../dist/runner/claim-secrets.js";
import { operatorDecisions } from "../dist/runner/jev-allowance.js";
import { heldFor } from "../dist/runner/run-child-host.js";
import { putSealedKey } from "../dist/server-keys.js";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { planeFor } from "../dist/tool-plane.js";

const at = (path) => new URL(path, import.meta.url).href;
const ACCESS = modelAccessOf({ kind: "host_login", provider: "claude", connection_id: "conn-1", generation: 1 });
const MODEL = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
const TOOLS = ["web_search", "web_fetch"];
const AGENT_OFF = { web_search: { jev: "off" } };
const SERVER_OFF = { AGENTRUN_WEB_JEV_OFF: "1" };
const OPERATOR = { AGENTRUN_JEV_ROUTE: "operator_gateway", AGENT_MODEL_BASE_URL: "https://gateway.example", AGENTRUN_JEV_OPERATOR_KEY: JEV_KEY };

/** A claim of a run on its host's login, on a server of `server` settings, as the runner makes it: the environment it
 *  reads for the run, what it holds for the run's process, and the questions each Jev request asked. */
async function claimed(t, server, toolSettings, { own = true } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "jev-off-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asked = join(dir, "asked.ndjson");
  writeFileSync(asked, "");
  writeFileSync(join(dir, "jev.mjs"), `import { appendFileSync } from "node:fs";
import fake from ${JSON.stringify(at("./fixtures/faux-jev.mjs"))};
export default async function jev(url, init) {
  appendFileSync(${JSON.stringify(asked)}, JSON.stringify(Object.keys(JSON.parse(init.body).questions)) + "\\n");
  return fake(url, init);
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
  const plane = { ...planeFor(server, { tools: TOOLS, ...(toolSettings ? { overrides: toolSettings } : {}) }, {}), web_search: "parallel", web_fetch: "kernel" };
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

const admitted = (server, plane) => modelAccessRunIssues({ kind: "agentic", harness: "claude-agent", model: MODEL, tools: TOOLS, webSpends: webModelSpends(server, plane.jev === "off") }, "agent-model");
const text = "Plain notes.";
const signal = () => new AbortController().signal;
/** What the run's process is handed: the claim's variables. A binding is no variable. */
const holdsKey = (env) => Object.getOwnPropertyNames(env).some((name) => String(env[name]).includes(JEV_KEY));

for (const [why, server, toolSettings] of [
  ["the agent's jev off, TypeSafe's key", {}, AGENT_OFF],
  ["the server's switch and a gate guard, TypeSafe's key", { ...SERVER_OFF, AGENTRUN_PAGE_GUARD: "gate" }, undefined],
  ["the agent's jev off, the operator's route", OPERATOR, AGENT_OFF],
  ["the server's switch and a gate guard, the operator's route", { ...OPERATOR, ...SERVER_OFF, AGENTRUN_PAGE_GUARD: "gate" }, undefined],
]) {
  test(`a run on its host's login, ${why}: admitted and checked, with no key in its hands, nothing to rank or pick with, and nothing booked to it`, async (t) => {
    const operator = "AGENTRUN_JEV_ROUTE" in server;
    const { env, held, plane, store, questions } = await claimed(t, { ...server }, toolSettings, { own: !operator });
    assert.deepEqual(admitted(server, plane), []);
    assert.equal(holdsKey(env), false, "the run's process is handed no key");
    assert.equal((await held.jev.page(text, signal())).injection, 0.92, "the runner answers the check");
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

test("the server's switch alone, and jev off with the guard off: no key, no check, 0 requests", async (t) => {
  for (const [server, toolSettings] of [[SERVER_OFF, undefined], [{ AGENTRUN_PAGE_GUARD: "off" }, AGENT_OFF], [{ ...SERVER_OFF, AGENTRUN_PAGE_GUARD: "off" }, undefined]]) {
    const { env, held, plane, questions } = await claimed(t, { ...server }, toolSettings);
    assert.deepEqual(admitted(server, plane), []);
    assert.equal(holdsKey(env), false);
    assert.equal(hostedJev(env), undefined, "no check kept");
    await assert.rejects(held.jev.page(text, signal()), /operator check/);
    assert.deepEqual(questions(), []);
  }
});

test("with Jev on, a run on its host's login is refused as before, and the advice names what admits it", () => {
  const server = { TYPESAFE_API_KEY: JEV_KEY };
  const issues = admitted(server, planeFor(server, { tools: TOOLS }, {}));
  assert.equal(issues.length, 1);
  assert.match(JSON.stringify(issues), /ranking off \(jev: \\"off\\"[^)]*AGENTRUN_WEB_JEV_OFF=1/);
});
