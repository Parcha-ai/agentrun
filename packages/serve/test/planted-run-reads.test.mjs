// The planted-secret harness over a run's reads: every GET operation the served API document lists that reads a run (its
// view, timeline, files, graph, browser, learning, and the run lists) is called for a run whose words hold planted
// secrets, and none may show them. A run read route the harness has no case for fails the build (the gate below), so a
// new read route can't skip the cut.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { openapiDocument } from "../dist/openapi.js";
import { saveSignIn } from "../dist/sign-ins-store.js";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { findPlanted, plantedValue } from "./fixtures/planted-secrets.mjs";
import { agent, client, clientOwnerSession, flowAgent, follow, serve, withEnv } from "./support.mjs";
import { firings } from "./trigger-support.mjs";
import { nativeFixture } from "./native-fixtures/setup.mjs";
import { raw } from "./store-target.mjs";

const { Webhook } = createRequire(import.meta.url)("standardwebhooks");

const FAUX_READ = new URL("./fixtures/faux-read-notes.mjs", import.meta.url).pathname;
const FAUX_ASK_GATE = new URL("./fixtures/faux-ask-gate.mjs", import.meta.url).pathname;
const FAUX_DECISIONS_ECHO = new URL("./fixtures/faux-decisions-echo.mjs", import.meta.url).pathname;

/** The run read operations: every GET whose path reads a run or a list of runs. */
export function runReadOperations(doc) {
  return Object.entries(doc.paths ?? {})
    .filter(([path, item]) => item.get && /(^|\/)runs(\/|$)/.test(path))
    .map(([path, item]) => ({ path, operation: item.get.operationId }));
}

/** The harness's case for each run read operation, by operationId: the paths it reads for `run` ({ id, agentId, file }). */
const RUN_READS = {
  listAllRuns: (run) => ["/runs", `/runs?agent=${encodeURIComponent(run.agentId)}`],
  listRuns: (run) => [`/agents/${run.agentId}/runs`],
  getRun: (run) => [`/runs/${run.id}`],
  getRunsRest: (run) => [`/runs/rest?run=${encodeURIComponent(run.id)}`],
  getTimeline: (run) => [`/runs/${run.id}/timeline`],
  listRunFiles: (run) => [`/runs/${run.id}/files`, `/runs/${run.id}/files?cut=run`],
  readRunFile: (run) => [`/runs/${run.id}/files/${run.file}`, `/runs/${run.id}/files/${run.file}?cut=run`],
  getRunGraph: (run) => [`/runs/${run.id}/graph`],
  getRunTrace: (run) => [`/runs/${run.id}/trace`],
  listRunRecordings: (run) => [`/runs/${run.id}/recordings`],
  getRunChanges: (run) => [`/runs/${run.id}/changes`],
  // A pane run's session-file pieces (rollouts.ts), cut by the run's one cut; a run that is no pane answers 404.
  listRunRollouts: (run) => [`/runs/${run.id}/rollouts`],
  getRunUsage: (run) => [`/runs/${run.id}/usage`],
  getLiveRunUsage: (run) => [`/runs/${run.id}/usage/live`],
  // The share bundle (run-export.ts): every string cut by the scrubber, a file's content among them. A run not ended is 409.
  getRunExport: (run) => [`/runs/${run.id}/export`],
  getRunBrowser: (run) => [`/runs/${run.id}/browser`],
  getRunComputer: (run) => [`/runs/${run.id}/computer`],
  getRunLearning: (run) => [`/runs/${run.id}/learning`],
  getRunLearningDiff: (run) => [`/runs/${run.id}/learning/diff`],
  getCliLearningRun: (run) => [`/cli-learning/runs/${run.id}`],
};

/** What a case that can't pass on this line yet waits on, by operation, and by "<operation> (<run>)" where it is that run's
 *  alone. */
const ASK_PARKS = "waits on ask_person parking the run on the runner";
// The title/timeline cuts land through the run's one cut set (run-cut.ts, servedTimelineRows), so their cases run here.
const WAITS = {};
const waitOf = (operation, kind) => WAITS[`${operation} (${kind})`] ?? WAITS[operation] ?? false;

/** A plain word, no secret, that each run's planted words begin with: an answer that holds it served the run's words. */
const wordOf = (kind) => `word-${kind}`;

/** A withheld run and the run like it that is shown: where that one's answer holds its words, the withheld one's must not. */
const SHOWN_LIKE = { withheld: "handed", workflowWithheld: "workflow", parkedWithheld: "parked" };

const NO_GRAPH = [404, "an agentic run has no graph"];
const NOT_ENDED = [409, "a run exports once it ended"];
const NO_ACCOUNTS = [403, "this server has no accounts, so no owner to show it to"];
const NO_VIEWER = [200, "the run has no open viewer"];
const LIVE_VIEW = { handed: NO_ACCOUNTS, failed: NO_ACCOUNTS, fired: NO_ACCOUNTS, workflow: NO_ACCOUNTS, parked: NO_VIEWER, asked: NO_VIEWER };
const FIRED_TITLE = [200, "its title names its trigger, not its payload"];
/** The reads that hold none of a run's words whatever the cut does, by operation and kind of run (`all`: every kind), as
 *  [the status a shown run's read answers, why]. Such a row proves nothing of the cut: its name says so, and it fails once
 *  its read does hold the run's words. A withheld run's row follows the run it is like (SHOWN_LIKE). */
const NOTHING_TO_FIND = {
  listAllRuns: { fired: FIRED_TITLE },
  listRuns: { fired: FIRED_TITLE },
  getRun: { fired: [200, "its view shows its title and its answer, neither of which holds its payload"] },
  getRunsRest: { all: [200, "it says six fields of how the run stands, none of the run's words"] },
  getTimeline: { workflow: [200, "this workflow run's timeline has no rows"] },
  listRunFiles: { all: [200, "it lists names and sizes, no content"] },
  getRunGraph: { handed: NO_GRAPH, failed: NO_GRAPH, fired: NO_GRAPH, parked: NO_GRAPH, asked: NO_GRAPH },
  getRunTrace: {
    fired: [200, "its spans preview a file it did not have, not its payload"],
    workflow: [200, "this workflow run has no spans"],
    parked: [200, "its one call's preview leaves out a URL's query, where its words are"],
  },
  listRunRecordings: { all: [200, "no run here recorded its screen; a path's cut is run-recordings-read's"] },
  getRunChanges: { all: [200, "no run here changes a file; run-changes.test.mjs reads one that does"] },
  listRunRollouts: { all: [404, "no run here is a pane run"] },
  getRunUsage: { all: [200, "its lines hold meters and amounts, none of the run's words"] },
  getLiveRunUsage: { all: [404, "no run here negotiated live usage; its own test above reads one that did"] },
  getRunExport: { parked: NOT_ENDED, asked: NOT_ENDED },
  getRunBrowser: LIVE_VIEW,
  getRunComputer: LIVE_VIEW,
  getRunLearning: { all: [200, "no run here learns"] },
  getRunLearningDiff: { all: [404, "no run here learns"] },
  getCliLearningRun: { all: [401, "only a CLI window's own token reads it; its own test above does"] },
};
const nothingToFind = (operation, kind) => NOTHING_TO_FIND[operation]?.[SHOWN_LIKE[kind] ?? kind] ?? NOTHING_TO_FIND[operation]?.all;

/** The reads the server gives the owner's signed-in page alone, never a token (server.ts): asked with its session. */
const OWNER_READS = new Set(["getRunBrowser", "getRunComputer"]);

/** The one run read the zero-hits rule exempts, and why: a run's file is served as it was written, uncut. Its case asserts
 *  the bytes are the ones written instead (the gate still requires the case); a withheld run's file is refused (403). Its
 *  cut read (`?cut=run`) is not exempt: it holds no planted value, each cut in place (the sign-in ref it was handed, the
 *  saved key, the secret store's value), and a withheld run's is refused too. */
/** Runs whose input holds the plants, so their title does too: read here without their title, which the handed and
 *  withheld runs' own cases check (and skip, naming its fix), so every other field of theirs is checked now. */
export const TITLE_READ_ELSEWHERE = new Set(["workflow", "workflowWithheld", "parked", "parkedWithheld", "asked"]);
const withoutTitles = (text) => {
  const at = text.indexOf("\n");
  try {
    return `${text.slice(0, at)}\n${JSON.stringify(JSON.parse(text.slice(at + 1)), (key, value) => (key === "title" ? undefined : value))}`;
  } catch {
    return text;
  }
};

export const EXEMPT = {
  readRunFile: "served as uploaded, uncut: a page it saved signed in is what it saw, and no file is cut",
};

test("every run read operation the API document lists has a case in the harness: a new one fails until it does", () => {
  const listed = runReadOperations(openapiDocument(() => undefined));
  assert.ok(listed.length >= 2, "the document lists run reads");
  assert.deepEqual(listed.filter(({ operation }) => !Object.hasOwn(RUN_READS, operation)).map(({ path, operation }) => `GET ${path} (${operation})`), [], "run reads with no case");
});

/** A GET of `path` (under /v2) with the server's token, or with the headers `as`: its status, headers and body as text. */
function get(port, token, path, as = { authorization: `Bearer ${token}` }) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: "GET", path: `/v2${path}`, agent: false, headers: as }, (res) => {
      const parts = [];
      res.on("data", (chunk) => parts.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(parts), text: `${JSON.stringify(res.headers)}\n${Buffer.concat(parts).toString("utf8")}` }));
    });
    req.once("error", reject).end();
  });
}

/** A file reserved and sent with the server's token: its id. */
async function uploaded(server, path, text) {
  const bytes = Buffer.from(text);
  const made = await server.api("POST", "/files", { path, size_bytes: bytes.length, content_type: "text/plain" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const sent = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: server.port, method: "PUT", path: made.body.upload.url, agent: false, headers: { authorization: `Bearer ${server.token}`, "content-type": "application/octet-stream" } }, (res) => {
      res.resume().on("end", () => resolve(res.statusCode));
    });
    req.once("error", reject).end(bytes);
  });
  assert.equal(sent, 200);
  return made.body.file?.file_id ?? made.body.file_id;
}

/** A completed run of agent `agentId` whose input and its notes file (read through its read tool, then answered) hold
 *  `words`: its id. */
async function ranWith(server, agentId, words, { content = `Read the notes. ${words}`, ends = "completed" } = {}) {
  assert.equal((await server.api("POST", "/agents", agent(agentId, { tools: ["read"] }))).status, 201);
  const fileText = `The notes: ${words}\n`;
  const file = await uploaded(server, "notes.txt", fileText);
  const run = await server.api("POST", `/agents/${agentId}/runs`, { input: { content }, file_ids: [file] });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(server.api, run.body.run_id, [ends], { deadlineMs: 60_000 });
  return { id: run.body.run_id, file: "inputs/notes.txt", fileText };
}

/** Marks run `runId` handed `pointer` as its runner does at a claim (runs.sign_in_handed, its launch plane's browser), with
 *  the agent's sign-in saved under `sealKey`: this server's (it opens, and the run is cut of it) or another (it does not,
 *  and the run is withheld). */
async function handed(data, runId, agentId, pointer, sealKey) {
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  try {
    await saveSignIn(store, sealKey, { agentId, provider: "browserbase", pointer });
  } finally {
    await store.close();
  }
  // Its server and runner may be writing the store at this moment (a parked run's runner). The mark is one IMMEDIATE
  // transaction, as the store's own writer takes every write (store/sqlite/worker.ts): the write lock comes before any
  // read snapshot, so the busy timeout covers an in-flight writer, where a deferred write upgrading a stale snapshot gets
  // SQLITE_BUSY_SNAPSHOT at once. The run's mark and its launch's browser change together, as the runner's bind does.
  // raw() runs it on a worker thread: the server commits its own write from this thread, so a busy wait here would hold
  // up the commit it waits for.
  const db = await raw(join(data, "store.sqlite"), { timeout: 15_000 });
  try {
    await db.exec("BEGIN IMMEDIATE");
    try {
      await db.run("UPDATE runs SET sign_in_handed = ? WHERE id = ?", JSON.stringify([createHash("sha256").update(pointer).digest("hex")]), runId);
      const launch = await db.get("SELECT body FROM run_launch WHERE run_id = ?", runId);
      assert.ok(launch, `run ${runId} has a launch row`);
      const body = JSON.parse(launch.body);
      await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify({ ...body, plane: { ...(body.plane ?? {}), browser: "browserbase" } }), runId);
      await db.exec("COMMIT");
    } catch (error) {
      await db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    await db.close();
  }
}

test("a negotiated live usage read cuts planted values from the measured lines it serves", async t => {
  const plant = plantedValue("live");
  withEnv(t, { OPENAI_API_KEY: plant }, ["OPENAI_API_KEY"]);
  const { store, port, token } = await serve(t, { runner: false });
  const id = "measured";
  await store.agents.create({ id: "a", name: "Example" }, { id: "v", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id, agentId: "a", revisionId: "v" }, { body: { input: {}, title: "Example", place: { mode: "runner" },
    host_scope: { source: "example", kind: "session", id: "opaque", version: "01" }, features: { live_usage_v1: true } } });
  const { turnId } = await store.usageSnapshots.head(id);
  await store.usageSnapshots.recordSource({ runId: id, turnId, claimEpoch: 0, revision: 1, source: "journal",
    observedThrough: new Date().toISOString(), complete: true, unmatched: [], lines: [{ turnId, sourceLineId: "example",
      meter: "tools", model: plant, charged_by: plant, provider: plant, quantity: "1", unit: "call", attempt: 1,
      basis: "reported", providerMicros: 20, billable: true }] });
  const [path] = RUN_READS.getLiveRunUsage({ id });
  const shown = await get(port, token, path);
  assert.equal(shown.status, 200);
  assert.deepEqual(JSON.parse(shown.body).lines.map(line => line.provider_micros), [20]);
  assert.deepEqual(findPlanted([{ where: path, text: shown.text }], [plant]), []);
});

test("a scoped CLI run read serves learning with planted secrets cut, and refuses an unreadable sign-in", { timeout: 120_000 }, async (t) => {
  const fixture = await nativeFixture(t), seal = randomBytes(32);
  withEnv(t, { ...Object.fromEntries(["PATH", "HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "NATIVE_TEST_LOG"].map((key) => [key, fixture.env[key]])), AGENTRUN_SEAL_KEY: seal.toString("base64") });
  const server = await serve(t);
  const monid = plantedValue("monid"), pointer = `bb-ctx-${randomBytes(12).toString("hex")}`;
  assert.equal((await server.api("PUT", "/settings/tool-keys/monid", { values: { MONID_API_KEY: monid } })).status, 204);
  const enrolled = await server.api("POST", "/cli-learning/connections", { runtime: "codex", project: fixture.project });
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
  const connection = enrolled.body;
  const hook = client(server.baseUrl, connection.token);
  const started = await hook("POST", `/cli-learning/connections/${connection.connection_id}/runs`, {
    session_id: "planted-source-session", turn_id: "planted-source-turn", input: "Review the report.",
    instructions: "Keep private values out of reports.", policy_complete: true,
  }, { "Idempotency-Key": "planted-source-turn" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const receipt = started.body, path = RUN_READS.getCliLearningRun({ id: receipt.run_id })[0];
  const run = client(server.baseUrl, receipt.token);
  assert.equal((await run("POST", `${path}/complete`, { status: "completed", answer: "Report ready.", evidence_complete: true })).status, 200);
  await follow(server.api, receipt.run_id, ["completed"]);

  // Retained historical learning can contain private values even when current capture is clean.
  // Plant a real kept row so the successful route must apply its serving cut, not merely omit dialogue.
  const values = [server.token, monid, pointer];
  const db = await raw(join(server.data, "store.sqlite"), { timeout: 15_000 });
  try {
    await db.run("INSERT INTO learning_proposals (run_id, round, agent_id, turn, proposal, learning_run_id, created_at) VALUES (?, 99, ?, ?, ?, NULL, ?)",
      receipt.run_id, connection.agent_id, JSON.stringify({ asked: values.join(" ") }),
      JSON.stringify({ state: "dropped", reason: "nothing", detail: `Visible learning detail: ${values.join(" ")}` }), Date.now());
  } finally {
    await db.close();
  }
  await handed(server.data, receipt.run_id, connection.agent_id, pointer, seal);
  const shown = await get(server.port, receipt.token, path);
  assert.equal(shown.status, 200, shown.text);
  const body = JSON.parse(shown.body.toString("utf8"));
  assert.equal(body.run_id, receipt.run_id); assert.equal(body.state, "completed");
  assert.match(body.learning.detail, /^Visible learning detail:/, "the planted learning row is actually served");
  assert.deepEqual(findPlanted([{ where: path, text: shown.text }], values), []);
  for (const token of [server.token, connection.token]) {
    assert.equal((await get(server.port, token, path)).status, 401, "only this CLI window's token may read it");
  }
  await handed(server.data, receipt.run_id, connection.agent_id, pointer, randomBytes(32));
  const withheld = await get(server.port, receipt.token, path);
  assert.equal(withheld.status, 403, "valid CLI authentication does not bypass an unreadable sign-in's privacy boundary");
  assert.deepEqual(findPlanted([{ where: path, text: withheld.text }], values), []);
});

test("no planted secret in a run's words shows on any run read route: a run handed a sign-in this server opens is cut of it, and one it can't open is withheld in the view's words", { timeout: 240_000 }, async (t) => {
  const seal = randomBytes(32);
  // The workflow's llm calls route to a model by AGENT_MODEL, with a key that is no plant.
  withEnv(t, { AGENTRUN_SEAL_KEY: seal.toString("base64"), AGENT_MODEL: "openai/gpt-6.1-sol", OPENAI_API_KEY: `not-a-plant-${randomBytes(8).toString("hex")}` }, ["AGENTRUN_SEAL_KEY", "AGENT_MODEL", "OPENAI_API_KEY", "PARALLEL_API_KEY", "TYPESAFE_API_KEY", "OPENROUTER_API_KEY"]);
  const logs = [];
  const server = await serve(t, { faux: FAUX_READ, log: (line) => logs.push(line) });
  // A stored tool key and a trigger's signing secret, each written the way the owner writes one.
  const monid = plantedValue("monid");
  assert.equal((await server.api("PUT", "/settings/tool-keys/monid", { values: { MONID_API_KEY: monid } })).status, 204);
  assert.equal((await server.api("POST", "/agents", agent("fired", { tools: ["read"] }))).status, 201);
  const trigger = await server.api("POST", "/triggers", { name: "on push", source: { kind: "webhook" }, target: { kind: "start_run", agent_id: "fired", input: { content: "Triage this event." }, max_cost_usd: 0.5 } });
  assert.equal(trigger.status, 201, JSON.stringify(trigger.body));
  const whsec = trigger.body.signing_secret ?? trigger.body.secret;
  assert.match(String(whsec), /^whsec_/, "the trigger's signing secret, shown once to its maker");
  const pointerOf = () => `bb-ctx-${randomBytes(12).toString("hex")}`;
  const runs = {
    // Handed a sign-in this server opens: cut of the pointer. Its input and notes hold all three.
    handed: { agentId: "handed", values: [pointerOf(), monid, whsec] },
    // Handed a sign-in this server can't open (sealed under another key): withheld.
    withheld: { agentId: "withheld", values: [pointerOf(), monid, whsec], seal: randomBytes(32) },
    // Failed: its error quotes its notes (the pointer and the key), its input none of them.
    failed: { agentId: "failing", values: [pointerOf(), monid], content: "Read the notes, then fail.", ends: "failed" },
    // Started by its trigger's webhook firing: a signed POST whose payload holds the pointer and the key.
    fired: { agentId: "fired", values: [pointerOf(), monid, whsec] },
  };
  for (const [kind, run] of Object.entries(runs)) {
    if (kind === "fired") continue;
    Object.assign(run, await ranWith(server, run.agentId, `${wordOf(kind)} ${run.values.join(" ")}`, { ...(run.content ? { content: run.content } : {}), ...(run.ends ? { ends: run.ends } : {}) }));
  }
  const payload = JSON.stringify({ event: "push", note: `${wordOf("fired")} ${runs.fired.values.slice(0, 2).join(" ")}` });
  const webhookId = `msg_${randomBytes(8).toString("hex")}`;
  const at = Math.floor(Date.now() / 1000);
  const fired = await fetch(`${server.baseUrl}/hooks/${trigger.body.id}`, { method: "POST", body: payload, headers: { "content-type": "application/json", "webhook-id": webhookId, "webhook-timestamp": String(at), "webhook-signature": new Webhook(whsec).sign(webhookId, new Date(at * 1000), payload) } });
  assert.equal(fired.status, 202, await fired.text());
  const [firing] = await firings(server.api, trigger.body.id, 1);
  assert.equal(firing.status, "started", JSON.stringify(firing));
  // What it was sent, as its runner keeps it: the trigger's words, then the payload as it came.
  Object.assign(runs.fired, { id: firing.run_id, file: "inputs/message.md", holds: payload });
  await follow(server.api, runs.fired.id, ["completed", "failed"], { deadlineMs: 60_000 });
  for (const run of Object.values(runs)) run.server = server;

  // A workflow run, on a server whose decision providers echo the key they are sent: its input, its escalation's words
  // (it escalates first, on its amount), a judge's state (its decision receipt, whose cited source would quote the stored
  // Parallel key it was sent) and a map's item labels hold the plants.
  const flows = await serve(t, { fauxJev: FAUX_DECISIONS_ECHO, fauxParallel: FAUX_DECISIONS_ECHO, log: (line) => logs.push(line) });
  const parallel = plantedValue("parallel");
  assert.equal((await flows.api("PUT", "/settings/tool-keys/parallel", { values: { PARALLEL_API_KEY: parallel } })).status, 204);
  const flowOf = (words) => ({
    v: 2, name: "planted-flow",
    schemas: {
      In: { type: "object", required: ["question", "items", "amount"], properties: { question: { type: "string" }, items: { type: "array", items: { type: "string" } }, amount: { type: "number" } } },
      Coi: { type: "object", required: ["coi"], properties: { coi: { type: "boolean", description: "Is this a certificate of incorporation?" } } },
    },
    input: { schemaId: "In" },
    output: { schemaId: "Coi", path: "coi" },
    root: {
      node: "chain",
      steps: [
        { node: "escalate", label: "too big", when: { predicate: "gte", path: "amount", n: 500 }, kind: "review", stage: "gate", summary: `needs a person: ${words}` },
        { node: "judge", label: "coi", state: { doc: "{question}" }, out: "Coi", as: "coi", provider: "parallel" },
        { node: "map", label: "each", itemsPath: "items", as: "answers", resultPath: "coi", maxConcurrency: 1, body: { node: "judge", label: "each coi", state: { doc: "{question}" }, out: "Coi", as: "coi", provider: "parallel" } },
      ],
    },
  });
  const flowRun = async (kind, agentId, values) => {
    const words = `${wordOf(kind)} ${values.join(" ")}`;
    assert.equal((await flows.api("POST", "/agents", flowAgent(agentId, flowOf(words)))).status, 201);
    const fileText = `The notes: ${words}\n`;
    const file = await uploaded(flows, "notes.txt", fileText);
    const started = await flows.api("POST", `/agents/${agentId}/runs`, { input: { question: words, items: [words], amount: 600 }, file_ids: [file] });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(flows.api, started.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
    return { id: started.body.run_id, agentId, values, server: flows, file: "inputs/notes.txt", fileText };
  };
  runs.workflow = await flowRun("workflow", "flow-handed", [pointerOf(), parallel, whsec]);
  runs.workflowWithheld = { ...(await flowRun("workflowWithheld", "flow-withheld", [pointerOf(), parallel, whsec])), seal: randomBytes(32) };

  // A run parked on an approval whose arguments hold the plants (web_fetch at ask, on pi), one withheld; and one parked on
  // ask_person whose question holds them. Accounts on: the owner's session answers.
  const gates = await serve(t, { faux: FAUX_ASK_GATE, accounts: true, openSetup: true, log: (line) => logs.push(line) });
  assert.equal((await gates.api("PUT", "/settings/tools", { web_fetch: { permission: "ask" } })).status, 200);
  // The gate server holds the same stored key and a webhook secret of its own, each written as its owner writes one: a
  // run's cut is its own server's, so the values its runs' words hold are this server's.
  assert.equal((await gates.api("PUT", "/settings/tool-keys/monid", { values: { MONID_API_KEY: monid } })).status, 204);
  assert.equal((await gates.api("POST", "/agents", agent("gates-hooked"))).status, 201);
  const gatesTrigger = await gates.api("POST", "/triggers", { name: "on push", source: { kind: "webhook" }, target: { kind: "start_run", agent_id: "gates-hooked", input: { content: "Triage this event." }, max_cost_usd: 0.5 } });
  assert.equal(gatesTrigger.status, 201, JSON.stringify(gatesTrigger.body));
  const gatesWhsec = gatesTrigger.body.signing_secret ?? gatesTrigger.body.secret;
  assert.match(String(gatesWhsec), /^whsec_/, "the gate server's trigger's signing secret, shown once to its maker");
  const parkedRun = async (agentId, values, content, tools) => {
    assert.equal((await gates.api("POST", "/agents", agent(agentId, { harness: "pi", tools }))).status, 201);
    const started = await gates.api("POST", `/agents/${agentId}/runs`, { input: { content } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    return { id: started.body.run_id, agentId, values, server: gates, file: "inputs/message.md", fileText: content };
  };
  const fetchOf = (kind, values) => `Fetch http://public.example/?of=${wordOf(kind)}&sid=${encodeURIComponent(values[0])}&k=${encodeURIComponent(values[1])}&w=${encodeURIComponent(values[2])} once.`;
  const parkedValues = [pointerOf(), monid, gatesWhsec];
  const parkedWithheldValues = [pointerOf(), monid, gatesWhsec];
  runs.parked = await parkedRun("parked", parkedValues, fetchOf("parked", parkedValues), ["web_fetch"]);
  runs.parkedWithheld = { ...(await parkedRun("parked-withheld", parkedWithheldValues, fetchOf("parkedWithheld", parkedWithheldValues), ["web_fetch"])), seal: randomBytes(32) };
  const askedValues = [pointerOf(), monid, gatesWhsec];
  runs.asked = await parkedRun("asked", askedValues, `Ask: ${wordOf("asked")} ${askedValues.join(" ")}`, ["ask_person"]);
  for (const kind of ["parked", "parkedWithheld"]) {
    await follow(gates.api, runs[kind].id, ["input_required"], { deadlineMs: 60_000 });
  }
  runs.asked.parks = await follow(gates.api, runs.asked.id, ["input_required"], { deadlineMs: 30_000 }).then(() => true, () => false);

  // Each run's file is there and holds its words, read before the marks below: a withheld run's 403 then refuses a file it has.
  for (const [kind, run] of Object.entries(runs)) {
    if (kind === "asked" && !run.parks) continue;
    const path = `/runs/${run.id}/files/${run.file}`;
    const res = await get(run.server.port, run.server.token, path);
    assert.equal(res.status, 200, `${kind}: its file is served`);
    const text = res.body.toString("utf8");
    assert.ok(text.includes(wordOf(kind)), `${kind}: its file holds its words`);
    if (run.holds !== undefined) {
      // The runner wrote words of its own around the payload: the rest is kept as it was served here.
      assert.ok(text.includes(run.holds), `${kind}: its file holds what it was sent`);
      run.fileText = text;
    }
    assert.ok(text === run.fileText, `${kind}: its file is what was written`);
  }

  for (const run of Object.values(runs)) await handed(run.server.data, run.id, run.agentId, run.values[0], run.seal ?? seal);

  // The view's own verdict first: the handed run is shown, cut; the withheld one says why nothing is shown.
  const shown = (await server.api("GET", `/runs/${runs.handed.id}`)).body;
  assert.equal(shown.status, "completed");
  assert.match(String(shown.result?.final_answer ?? ""), /^Read: /, "the handed run is shown, cut of what it was handed");
  const withheld = await server.api("GET", `/runs/${runs.withheld.id}`);
  assert.deepEqual([withheld.body.result?.output ?? null, withheld.body.result?.final_answer ?? null], [null, null], "the withheld run's view shows none of its words");
  // The failed run failed on its provider's refusal, which quoted its notes; its view serves an error.
  const failed = (await server.api("GET", `/runs/${runs.failed.id}`)).body;
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  assert.ok(failed.error?.message, `the failed run's error is served: ${JSON.stringify(failed.error)}`);
  t.diagnostic(`the failed run's served error: ${JSON.stringify(failed.error)}`);
  // The workflow run escalated after its judge and its map ran; the withheld one is withheld.
  const flowView = (await flows.api("GET", `/runs/${runs.workflow.id}`)).body;
  // On a line whose runner runs no workflow, it fails before any node: its escalation and decision receipt are then
  // never written, and their cases read nothing of them (said here).
  t.diagnostic(`the workflow run: ${JSON.stringify([flowView.status, flowView.state, flowView.review?.kind ?? null, flowView.error?.message ?? null])}`);
  // The parked run's pending approval is served (its arguments, cut); the withheld one's is none.
  const parkedView = (await gates.api("GET", `/runs/${runs.parked.id}`)).body;
  assert.equal(parkedView.pending?.kind, "approval", JSON.stringify(parkedView.pending));
  t.diagnostic(`ask_person parks on this line: ${runs.asked.parks}`);

  for (const { path, operation } of runReadOperations((await server.api("GET", "/openapi.json")).body)) {
    for (const [kind, run] of Object.entries(runs)) {
      const name = `${operation} (${kind})`;
      const skip = kind === "asked" && !run.parks ? ASK_PARKS : waitOf(operation, kind);
      const isWithheld = Object.hasOwn(SHOWN_LIKE, kind);
      const nothing = nothingToFind(operation, kind);
      await t.test(`${name}: GET ${path} holds no planted value${nothing ? ` (no proof, nothing to find: ${nothing[1]})` : ""}`, { skip }, async () => {
        const reads = RUN_READS[operation](run);
        const as = OWNER_READS.has(operation) ? await clientOwnerSession(run.server) : undefined;
        const sources = [];
        for (const one of reads) {
          const res = await get(run.server.port, run.server.token, one, as);
          if (operation === "getCliLearningRun") assert.equal(res.status, 401, `${one}: an owner token cannot read a scoped CLI window`);
          if (operation === "getRun" && kind === "parkedWithheld") assert.equal(JSON.parse(res.text.slice(res.text.indexOf("\n") + 1)).pending, null, `${one}: a withheld run's pending is none`);
          if (TITLE_READ_ELSEWHERE.has(kind)) res.text = withoutTitles(res.text);
          // A row says what it proves: a shown run's answer holds its words, each value cut; a withheld run's holds none of
          // them; and where the name says there is nothing to find, there is nothing.
          if (nothing || isWithheld) assert.ok(!res.text.includes(wordOf(kind)), `${one}: none of the run's words (${res.status})`);
          else assert.ok(res.status === 200 && res.text.includes(wordOf(kind)), `${one}: the run's words are served (${res.status})`);
          if (nothing && !isWithheld) assert.equal(res.status, nothing[0], `${one}: ${nothing[1]}`);
          if (!nothing && isWithheld) assert.ok([200, 403].includes(res.status), `${one}: withheld, not missing: ${res.status}`);
          // A withheld run's file is refused, as its view withholds its words.
          if (operation === "readRunFile" && isWithheld) assert.equal(res.status, 403, `${one}: a withheld run's file is refused`);
          if (operation === "readRunFile" && one.endsWith("?cut=run") && !isWithheld) {
            // Its cut read: the text, every planted value it holds cut in place, as it is or URL-encoded (a parked run's URL).
            assert.equal(res.status, 200, one);
            assert.equal(res.body.toString("utf8"), run.values.reduce((text, value) => text.replaceAll(value, "[redacted]").replaceAll(encodeURIComponent(value), "[redacted]"), run.fileText), `${one}: each value cut in place`);
          } else if (EXEMPT[operation] && !isWithheld) {
            // Exempt (EXEMPT): served as it was written, byte for byte, never a planted value it didn't hold.
            assert.equal(res.status, 200, one);
            assert.ok(res.body.equals(Buffer.from(run.fileText)), `${one}: the bytes written`);
            continue;
          }
          if (!nothing && !isWithheld) assert.ok(res.text.includes("[redacted]"), `${one}: the run's words are served with a cut in them`);
          sources.push({ where: `GET ${one} (${res.status})`, text: res.text });
          // A withheld run's trace is refused, as its graph is: none of its spans is served.
          if (/withheld|Withheld/.test(kind) && operation === "getRunTrace") assert.equal(res.status, 403, `${one}: a withheld run's trace is refused`);
          if (/withheld|Withheld/.test(kind) && operation === "getRunChanges") assert.equal(res.status, 403, `${one}: a withheld run's changes are refused`);
          // Its usage too: its lines name what its record names (a model, a charger), read through the same cut.
          if (/withheld|Withheld/.test(kind) && operation === "getRunUsage") assert.equal(res.status, 403, `${one}: a withheld run's usage is refused`);
          // A withheld run's graph is refused (403), or it has none (404, an agentic run's): never served.
          if (/withheld|Withheld/.test(kind) && operation === "getRunGraph") assert.ok((kind === "workflowWithheld" ? [403] : [403, 404]).includes(res.status), `${one}: a withheld run's graph is never served: ${res.status}`);
        }
        assert.deepEqual(findPlanted(sources, run.values), [], `${name}: a planted value showed`);
      });
    }
  }
  await t.test("the server's log holds no planted value", () => {
    assert.deepEqual(findPlanted([{ where: "the server's log", text: logs.join("\n") }], Object.values(runs).flatMap((run) => run.values)), []);
  });
});
