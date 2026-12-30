// A run's file read under the run's own cut (GET /v2/runs/{id}/files/{path}?cut=run) for what its caller handed it: its
// own model key (model_key), as its MCP credentials and tool keys, sealed in its launch (store/seal.ts). While the run
// holds them, a cut read cuts them from its files by value. Its end erases them, and writes in their place its census:
// where in each file they sat, never the values (run-census.ts). After the end a cut read cuts a file by its census entry
// while the file's bytes are the ones counted, and withholds it (403) otherwise: edited or written after the end, or a
// run whose end erased them with no census (the marker, or a "pending" an earlier build left). A run never
// handed a secret reads as before. A launch whose sealed part doesn't open here withholds the run, as an unreadable sign-in
// does. Read raw, a file of a run that is shown is the bytes as written. The model gateway is a loopback stand-in (fixtures/faux-gateway.mjs) behind a front that holds
// the run's first model call, so the test acts while the run is live.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import * as handedValues from "../dist/handed-values.js";
import { WITHHELD_TITLE } from "../dist/run-view.js";
import { agent, follow, runDir, serve, withEnv } from "./support.mjs";

const { Webhook } = createRequire(import.meta.url)("standardwebhooks");

const KEY = `not-a-secret-${"handed-cut-model-key"}-5e09b7`;
const KEY_TWO = `not-a-secret-${"handed-cut-message-key"}-0d2f91`;
const SERVER_KEY = `not-a-secret-${"handed-cut-server-key"}-a41c33`;
/** Every variable these tests set or clear. */
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "AGENTRUN_SERVE_GRADE_MODEL", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const get = (baseUrl, token, path) => fetch(`${baseUrl}${path}`, { headers: { authorization: `Bearer ${token}` } });

/** Waits for `check` to hold, up to `ms`. */
async function until(check, what, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await sleep(50);
  }
}

/** A front for gateway `gw` on loopback that holds the first POST until `release()`. */
async function heldFront(t, gw) {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let first = true;
  const seen = [];
  const front = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === "POST") seen.push(req.url);
    if (req.method === "POST" && first) {
      first = false;
      await held;
    }
    try {
      const answer = await fetch(`${gw.url}${req.url}`, { method: req.method, headers: { "content-type": "application/json", authorization: req.headers.authorization ?? "" }, body: req.method === "POST" ? Buffer.concat(chunks) : undefined });
      res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" });
      res.end(Buffer.from(await answer.arrayBuffer()));
    } catch {
      res.destroy();
    }
  });
  await new Promise((resolve) => front.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (front.closeAllConnections(), front.close(resolve))));
  return { url: `http://127.0.0.1:${front.address().port}`, seen, release: () => release() };
}

/** A run started with `start` (extra start fields) on a server whose model gateway answers `text`, held at its first model
 *  call: the server, the run, its work folder, and `release` to let its turn go on. `serverKey`: the server's own key.
 *  `setup`: what to do on the server before the run starts. `options`: the server's own, a test's seams among them.
 *  `started`: the create's answer. */
async function liveRun(t, { start = {}, serverKey, text = "Answered.", setup, options = {} } = {}) {
  const gw = await startFauxGateway({ text });
  t.after(() => gw.close());
  const front = await heldFront(t, gw);
  withEnv(t, { AGENT_MODEL_BASE_URL: front.url, AGENT_MODEL: "claude-sonnet-5-5", ...(serverKey ? { AGENT_MODEL_API_KEY: serverKey } : {}) }, NAMES);
  const server = await serve(t, { faux: undefined, ...options });
  if (setup) await setup(server);
  assert.equal((await server.api("POST", "/agents", agent("handed"))).status, 201);
  const started = await server.api("POST", "/agents/handed/runs", { input: { content: "Answer." }, ...start });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await until(() => front.seen.length >= 1, "the turn's first model call reached the front");
  const work = join(runDir(server.data, runId), "work");
  await mkdir(join(work, "out"), { recursive: true });
  const ended = async () => {
    front.release();
    const { last, rows } = await follow(server.api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
    assert.equal(last.status, "completed", JSON.stringify(rows.slice(-3)));
    await until(async () => (await server.store.runs.launch(runId)).sealed === null, "its end erased what it was handed");
  };
  return { ...server, runId, work, started: started.body, release: () => front.release(), ended };
}

/** A cut read of run `runId`'s file `path`: [status, text or error code]. Its bytes decoded with a byte order mark kept
 *  (Response.text() drops one). */
async function cutRead({ baseUrl, token, runId }, path) {
  const res = await get(baseUrl, token, `/runs/${runId}/files/${path}?cut=run`);
  return res.status === 200 ? [200, new TextDecoder("utf-8", { ignoreBOM: true }).decode(await res.arrayBuffer())] : [res.status, (await res.json()).error?.code];
}

/** The raw write, on a thread of its own: node:sqlite waits out a lock synchronously, on the thread that asked. */
const WRITER = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(workerData.file, { timeout: workerData.timeout });
try {
  db.prepare(workerData.sql).run(...workerData.params);
} finally {
  db.close();
}
`;

/** One raw write to the server's store under `data`, waiting out a live runner's write as long as a loaded box holds one.
 *  It runs on a worker thread. The server and runner of this test live in this process, and each store transaction of
 *  theirs is driven step by step from this thread. A write here that waited on their lock would block this thread, so
 *  the transaction holding that lock could never commit and the wait would end in "database is locked". */
async function write(data, sql, ...params) {
  const worker = new Worker(WRITER, { eval: true, workerData: { file: join(data, "store.sqlite"), timeout: 30_000, sql, params } });
  await new Promise((resolve, reject) => {
    worker.once("error", reject);
    worker.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`the raw write's thread ended with code ${code}`))));
  });
}

/** Run `runId`'s launch census set to `census` in the server's store, as an end that wrote it would leave it. */
const setCensus = (data, runId, census) => write(data, "UPDATE run_launch SET census = ? WHERE run_id = ?", census, runId);

/** Run `runId`'s launch sealed part replaced by bytes that don't open under any key. */
const damageSeal = (data, runId) => write(data, "UPDATE run_launch SET sealed = ? WHERE run_id = ?", new Uint8Array(64).fill(9), runId);

/** `body` posted to trigger `triggerId`'s webhook, signed with its `secret` (Standard Webhooks): its status and answer. */
async function hook(baseUrl, triggerId, body, secret) {
  const id = `msg_${randomBytes(8).toString("hex")}`;
  const at = Math.floor(Date.now() / 1000);
  const res = await fetch(`${baseUrl}/hooks/${triggerId}`, { method: "POST", headers: { "webhook-id": id, "webhook-timestamp": String(at), "webhook-signature": new Webhook(secret).sign(id, new Date(at * 1000), body) }, body });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test("a run's own model_key is cut from its files by a cut read while it runs, and after its end by its census; a file edited or written after the end is withheld; read raw, the bytes as written", { timeout: 180_000 }, async (t) => {
  // The model's answer says the key too: what the runner keeps of the run (its view, its list row) is cut as it is written.
  const run = await liveRun(t, { start: { model_key: KEY }, text: `Done, with ${KEY}.` });
  const notes = `key=${KEY}\nthe rest stays.\n`;
  const deep = `# ñandú\n\n→ ${KEY} ✓\n`;
  await writeFile(join(run.work, "notes.txt"), notes);
  await writeFile(join(run.work, "out", "deep.md"), deep);
  await writeFile(join(run.work, "clean.txt"), "nothing held here\n");
  // A file the run named by its key: the census names each file by a MAC of its path, so the key stays out of it.
  await writeFile(join(run.work, `cache-${KEY}.txt`), "cached\n");

  assert.deepEqual(await cutRead(run, "notes.txt"), [200, "key=[redacted]\nthe rest stays.\n"], "live: cut by the value its launch holds");
  assert.deepEqual(await cutRead(run, "out/deep.md"), [200, "# ñandú\n\n→ [redacted] ✓\n"]);

  await run.ended();
  const launch = await run.store.runs.launchWithCensus(run.runId);
  assert.equal(launch.census && Object.keys(JSON.parse(launch.census).files).length, 5, `its census in the erased key's place, each of its 5 files counted (inputs/message.md too): ${launch.census}`);
  assert.equal(launch.census.includes(KEY), false, "the census holds no key");
  assert.deepEqual(await cutRead(run, "notes.txt"), [200, "key=[redacted]\nthe rest stays.\n"], "ended: cut by its census");
  assert.deepEqual(await cutRead(run, `cache-${KEY}.txt`), [200, "cached\n"], "ended: the file named by the key found by its path");
  assert.deepEqual(await cutRead(run, "out/deep.md"), [200, "# ñandú\n\n→ [redacted] ✓\n"], "a file in a folder, past multibyte text");
  assert.deepEqual(await cutRead(run, "clean.txt"), [200, "nothing held here\n"], "a file that held none reads whole");
  const rawNotes = await get(run.baseUrl, run.token, `/runs/${run.runId}/files/notes.txt`);
  assert.equal(await rawNotes.text(), notes, "read raw: the bytes as written");

  // What a list row or the run's view shows was cut as it was written, under the key: the listing's cache, keyed on the
  // server's secrets, holds no row a later read could cut of more.
  const shown = JSON.stringify([(await run.api("GET", `/runs/${run.runId}`)).body, (await run.api("GET", "/runs")).body]);
  assert.equal(shown.includes(KEY), false, "not in its view or its list row");

  await writeFile(join(run.work, "notes.txt"), `${notes}one more line\n`);
  assert.deepEqual(await cutRead(run, "notes.txt"), [403, "forbidden"], "edited after the end: not the bytes counted, withheld");
  await writeFile(join(run.work, "later.txt"), `copied ${KEY}\n`);
  assert.deepEqual(await cutRead(run, "later.txt"), [403, "forbidden"], "written after the end: no entry, withheld");
  await writeFile(join(run.work, "clean.txt"), "nothing held here\n");
  assert.deepEqual(await cutRead(run, "clean.txt"), [200, "nothing held here\n"], "the same bytes again read as counted");
});

test("an ended run's export carries none of its files once its end erased what its caller handed it: its census says where those sat in a file, never in a name", { timeout: 180_000 }, async (t) => {
  const run = await liveRun(t, { start: { model_key: KEY } });
  // Prose with no label a pattern reads, and a file named by the key: only the census knows either holds it.
  await writeFile(join(run.work, "notes.txt"), `seen ${KEY} here\n`);
  await writeFile(join(run.work, `cache-${KEY}.txt`), "cached\n");
  await writeFile(join(run.work, "clean.txt"), "nothing held here\n");
  await run.ended();
  const res = await until(async () => {
    const answer = await get(run.baseUrl, run.token, `/runs/${run.runId}/export`);
    return answer.status === 409 ? (await answer.body?.cancel(), undefined) : answer;
  }, "the run settled for its export");
  assert.equal(res.status, 200);
  const body = await res.text();
  for (const [form, value] of [["raw", KEY], ["JSON", JSON.stringify(KEY).slice(1, -1)], ["URL", encodeURIComponent(KEY)], ["base64", Buffer.from(KEY).toString("base64")], ["its middle", "handed-cut-model-key"]]) {
    assert.equal(body.includes(value), false, `the handed key (${form}) is not in the bundle`);
  }
  const doc = JSON.parse(body);
  assert.deepEqual(doc.files, [], "no file carried, its content or its name");
  assert.deepEqual(doc.omitted.filter((one) => one.what === "file"), [], "no file named in what was left out");
  assert.ok(doc.omitted.some((one) => one.what === "files" && one.why === "uncounted"), `the files left out as uncounted: ${JSON.stringify(doc.omitted)}`);
});

test("a run create's answer gives back no input that holds a key the same body hands the run: what the server wrote of it is cut of the key, so the answer's input is null", { timeout: 180_000 }, async (t) => {
  const run = await liveRun(t, { start: { model_key: KEY, input: { content: `Use ${KEY} for the call.` } } });
  assert.equal(run.started.input, null, JSON.stringify(run.started.input));
  assert.equal(JSON.stringify(run.started).includes(KEY), false, "the handed key is nowhere in the create's answer");
  await run.ended();
});

test("an ended run's export carries no key its caller handed it in the run's own text: its input words in the title, the answer that names it", { timeout: 180_000 }, async (t) => {
  // The caller names the key it hands in the input (a run's title is made from its input's words), and the model says it
  // back. Its end erased the key from what its launch holds; the run's text was stored cut of it, and the export carries it so.
  const run = await liveRun(t, { start: { model_key: KEY, input: { content: `Use ${KEY} for the call.` } }, text: `Called with ${KEY} as asked.` });
  await run.ended();
  const res = await until(async () => {
    const answer = await get(run.baseUrl, run.token, `/runs/${run.runId}/export`);
    return answer.status === 409 ? (await answer.body?.cancel(), undefined) : answer;
  }, "the run settled for its export");
  assert.equal(res.status, 200);
  const body = await res.text();
  for (const [form, value] of [["raw", KEY], ["JSON", JSON.stringify(KEY).slice(1, -1)], ["URL", encodeURIComponent(KEY)], ["base64", Buffer.from(KEY).toString("base64")], ["its middle", "handed-cut-model-key"]]) {
    assert.equal(body.includes(value), false, `the handed key (${form}) is not in the bundle: ${body.slice(0, 600)}`);
  }
  const doc = JSON.parse(body);
  assert.equal(doc.run.title, "Use [redacted] for the call.", "its title, made of its input's words, carried cut");
  assert.equal(doc.run.result?.final_answer, "Called with [redacted] as asked.", "its answer carried cut");
});

test("an ended run whose end erased its secrets with no census (the marker, or a pending an earlier build left) withholds its files", { timeout: 180_000 }, async (t) => {
  const handed = await liveRun(t, { start: { model_key: KEY } });
  await writeFile(join(handed.work, "notes.txt"), "plain words\n");
  await handed.ended();
  assert.deepEqual(await cutRead(handed, "notes.txt"), [200, "plain words\n"], "counted at its end");
  // A "pending" 0027 or an earlier build left is no census this build reads.
  await setCensus(handed.data, handed.runId, JSON.stringify("pending"));
  assert.deepEqual(await cutRead(handed, "notes.txt"), [403, "forbidden"], "a pending left over: withheld");
  await setCensus(handed.data, handed.runId, JSON.stringify("unscanned"));
  assert.deepEqual(await cutRead(handed, "notes.txt"), [403, "forbidden"], "the marker: withheld");
});

test("a run never handed a secret has no census and its files read cut by the server's secrets alone, before and after its end", { timeout: 180_000 }, async (t) => {
  const plain = await liveRun(t, { serverKey: SERVER_KEY });
  await writeFile(join(plain.work, "notes.txt"), `server=${SERVER_KEY}\n`);
  assert.deepEqual(await cutRead(plain, "notes.txt"), [200, "server=[redacted]\n"]);
  await plain.release();
  const { last } = await follow(plain.api, plain.runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.equal(last.status, "completed");
  assert.equal((await plain.store.runs.launchWithCensus(plain.runId)).census, null, "never handed one: no census");
  await writeFile(join(plain.work, "later.txt"), `server=${SERVER_KEY}\n`);
  assert.deepEqual(await cutRead(plain, "later.txt"), [200, "server=[redacted]\n"], "a file written after its end reads as before");
});

test("a run whose launch's sealed part doesn't open here is withheld, as a run whose sign-in can't be read: its files from a cut read and a raw one, its view", { timeout: 180_000 }, async (t) => {
  const run = await liveRun(t, { start: { model_key: KEY } });
  await writeFile(join(run.work, "notes.txt"), "plain words\n");
  assert.deepEqual(await cutRead(run, "notes.txt"), [200, "plain words\n"]);
  await damageSeal(run.data, run.runId);
  assert.deepEqual(await cutRead(run, "notes.txt"), [403, "forbidden"], "what it was handed can't be read back: withheld, never cut of less");
  const rawNotes = await get(run.baseUrl, run.token, `/runs/${run.runId}/files/notes.txt`);
  assert.equal(rawNotes.status, 403, "read raw too: the whole run is withheld, never shown cut of a shorter list");
  assert.equal((await run.api("GET", `/runs/${run.runId}`)).body.title, WITHHELD_TITLE, "its view withheld");
  // Its kept listing was built while its launch opened, cut of the key then: built again (a write that moves what its
  // view shows), it is withheld too.
  await write(run.data, "UPDATE runs SET list_mark = list_mark + 1 WHERE id = ?", run.runId);
  const row = (await run.api("GET", "/runs")).body.runs.find((one) => one.run_id === run.runId);
  assert.equal(row?.title, WITHHELD_TITLE, `its list row withheld: ${JSON.stringify(row)}`);
  run.release();
});

/** What run `run` shows of itself: its view's title, and its view, list row and timeline as text. */
async function served(run) {
  const view = (await run.api("GET", `/runs/${run.runId}`)).body;
  const row = (await run.api("GET", "/runs")).body.runs.find((one) => one.run_id === run.runId);
  const timeline = (await run.api("GET", `/runs/${run.runId}/timeline`)).body;
  return { title: view.title, text: JSON.stringify([view, row, timeline]) };
}

test("a key its caller typed into a start's input is cut where the server writes it, so the run's title never shows it after its end erased the key", { timeout: 180_000 }, async (t) => {
  const run = await liveRun(t, { start: { model_key: KEY, input: { content: `Use the key ${KEY} for this.` } } });
  assert.equal((await served(run)).text.includes(KEY), false, "live: not in its view, list row or timeline");
  await run.ended();
  const ended = await served(run);
  assert.equal(ended.title.includes(KEY), false, `after the end, when the key is erased: not in its title (${ended.title})`);
  assert.equal(ended.text.includes(KEY), false, "nor anywhere in its view, list row or timeline");
  assert.match(ended.title, /Use the key \[redacted\] for this/, "cut in place");
  assert.equal(JSON.stringify((await run.store.runs.launch(run.runId)).body).includes(KEY), false, "not in the stored launch body");
});

test("a message's text is cut of the key it hands and of the one the run held, so neither shows after the run's end", { timeout: 180_000 }, async (t) => {
  const run = await liveRun(t, { start: { model_key: KEY } });
  const sent = await run.api("POST", `/runs/${run.runId}/messages`, { content: `Again: ${KEY_TWO}, not ${KEY}.`, model_key: KEY_TWO });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const held = (text) => text.includes(KEY) || text.includes(KEY_TWO);
  assert.equal(held((await served(run)).text), false, "live: not in its view, list row or timeline");
  await run.ended();
  assert.equal(held((await served(run)).text), false, "after the end: not in its view, list row or timeline");
  const commands = (await run.store.commands(run.runId, 0)).map((command) => command.body);
  assert.equal(held(JSON.stringify(commands)), false, "not in the message's stored command row");
  assert.match(JSON.stringify(commands), /Again: \[redacted\], not \[redacted\]\./, "cut in place");
});

test("a trigger's message to a run that says the key the run was handed is cut of it where it is written, as a person's message is", { timeout: 180_000 }, async (t) => {
  const run = await liveRun(t, { start: { model_key: KEY, max_cost_usd: 1 } });
  const made = await run.api("POST", "/triggers", { name: "inbox", source: { kind: "webhook" }, target: { kind: "message_run", run_id: run.runId, input: { content: `Use ${KEY} again.` } } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const fired = await hook(run.baseUrl, made.body.id, "{}", made.body.signing_secret);
  assert.equal(fired.status, 202, JSON.stringify(fired.body));
  const bodies = async () => (await run.store.commands(run.runId, 0)).map((command) => command.body);
  await until(async () => (await bodies()).some((body) => body?.answers === false), "the firing's message row");
  const commands = JSON.stringify(await bodies());
  assert.equal(commands.includes(KEY), false, `not in the firing's stored command row: ${commands}`);
  assert.match(commands, /Use \[redacted\] again\./, "cut in place");
  assert.equal((await served(run)).text.includes(KEY), false, "not in its view, list row or timeline");
  run.release();
});

test("two messages at once, one that hands a new model_key and one that says that key without handing it: the second, written after the first, is cut of it, so it never shows after the run's end", { timeout: 180_000 }, async (t) => {
  // The first message is held at its door (beforeSubmit), inside its agent's turn, before its seal is written; the second
  // is sent then, and the first let go once the second waits behind it for that turn (deleteTurnQueued).
  let reached;
  const atDoor = new Promise((resolve) => (reached = resolve));
  let open;
  const door = new Promise((resolve) => (open = resolve));
  let behind;
  const waiting = new Promise((resolve) => (behind = resolve));
  const options = {
    beforeSubmit: async (_runId, content) => {
      if (content !== "First.") return;
      reached();
      await door;
    },
    deleteTurnQueued: () => behind(),
  };
  const run = await liveRun(t, { start: { model_key: KEY }, options });
  const first = run.api("POST", `/runs/${run.runId}/messages`, { content: "First.", model_key: KEY_TWO });
  await atDoor;
  const second = run.api("POST", `/runs/${run.runId}/messages`, { content: `Second: ${KEY_TWO}.` });
  await waiting;
  open();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.status, 202, JSON.stringify(one.body));
  assert.equal(two.status, 202, JSON.stringify(two.body));
  const commands = JSON.stringify((await run.store.commands(run.runId, 0)).map((command) => command.body));
  assert.equal(commands.includes(KEY_TWO), false, `not in the second message's stored command row: ${commands}`);
  assert.match(commands, /Second: \[redacted\]\./, "cut in place");
  await run.ended();
  assert.equal((await served(run)).text.includes(KEY_TWO), false, "after the end erased it: not in its view, list row or timeline");
});

test("a message that hands a new model_key mid-turn keeps the one it replaced cut from the run's files, live and after its end by its census", { timeout: 180_000 }, async (t) => {
  const run = await liveRun(t, { start: { model_key: KEY } });
  await writeFile(join(run.work, "notes.txt"), `first=${KEY}\n`);
  const sent = await run.api("POST", `/runs/${run.runId}/messages`, { content: "Go on.", model_key: KEY_TWO });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await writeFile(join(run.work, "both.txt"), `first=${KEY}\nsecond=${KEY_TWO}\n`);
  assert.deepEqual(await cutRead(run, "notes.txt"), [200, "first=[redacted]\n"], "live: the replaced key is still cut");
  assert.deepEqual(await cutRead(run, "both.txt"), [200, "first=[redacted]\nsecond=[redacted]\n"], "and the new one");
  await run.ended();
  assert.equal((await run.store.runs.launchWithCensus(run.runId)).census.includes(KEY), false, "the census holds no key");
  assert.deepEqual(await cutRead(run, "notes.txt"), [200, "first=[redacted]\n"], "ended: its census counted the replaced key");
  assert.deepEqual(await cutRead(run, "both.txt"), [200, "first=[redacted]\nsecond=[redacted]\n"]);
});

test("a message that hands a new key to a run whose launch's sealed part doesn't open here is refused, and the run stays withheld: what it held is not known", { timeout: 180_000 }, async (t) => {
  const run = await liveRun(t, { start: { model_key: KEY } });
  await writeFile(join(run.work, "notes.txt"), `first=${KEY}\n`);
  await damageSeal(run.data, run.runId);
  const sent = await run.api("POST", `/runs/${run.runId}/messages`, { content: "Go on.", model_key: KEY_TWO });
  assert.deepEqual([sent.status, sent.body.error?.details?.reason], [409, "withheld"], JSON.stringify(sent.body));
  assert.deepEqual(await cutRead(run, "notes.txt"), [403, "forbidden"], "no fresh seal makes the run read cut of the new key alone");
  run.release();
});

test("a message to a run whose launch's sealed part doesn't open here is refused (409 not_continuable, reason withheld), never written uncut: the key it says is in no command row, nor anywhere the run is served after its end", { timeout: 180_000 }, async (t) => {
  const run = await liveRun(t, { start: { model_key: KEY } });
  await damageSeal(run.data, run.runId);
  const sent = await run.api("POST", `/runs/${run.runId}/messages`, { content: `Use ${KEY} again.` });
  assert.deepEqual([sent.status, sent.body.error?.code, sent.body.error?.details?.reason], [409, "not_continuable", "withheld"], JSON.stringify(sent.body));
  assert.equal(sent.body.error.message, handedValues.WITHHELD_MESSAGE);
  const commands = JSON.stringify((await run.store.commands(run.runId, 0)).map((command) => command.body));
  assert.equal(commands.includes(KEY), false, `in no command row: ${commands}`);
  await run.ended();
  assert.equal((await served(run)).text.includes(KEY), false, "after its end: not in its view, list row or timeline");
});

test("a file that starts with a byte order mark, or holds one later, is cut at the same bytes after the run's end as while it ran: no end of the key shows", { timeout: 180_000 }, async (t) => {
  const run = await liveRun(t, { start: { model_key: KEY } });
  const bom = `\uFEFFkey=${KEY}\nthe rest stays.\n`;
  const inner = `\uFEFFfirst\n\uFEFFkey=${KEY} done\n`;
  await writeFile(join(run.work, "bom.txt"), bom);
  await writeFile(join(run.work, "inner.txt"), inner);
  const live = [await cutRead(run, "bom.txt"), await cutRead(run, "inner.txt")];
  for (const [status, text] of live) assert.ok(status === 200 && text.includes("key=[redacted]") && !text.includes(KEY.slice(-3)), `live: cut by value (${text})`);
  await run.ended();
  const ended = [await cutRead(run, "bom.txt"), await cutRead(run, "inner.txt")];
  assert.deepEqual(ended, live, "ended: the census cuts the same characters, no end of the key left over");
  assert.deepEqual(live, [[200, "\uFEFFkey=[redacted]\nthe rest stays.\n"], [200, "\uFEFFfirst\n\uFEFFkey=[redacted] done\n"]], "the mark served as written, as a raw read serves it");
});

test("a handed MCP Basic header whose key is the user (`-u KEY:`) has the key cut from the run's files alone, live and after its end by its census", { timeout: 180_000 }, async (t) => {
  // The lead's case: an API that takes its key as the Basic user with no password, and a file that holds the key bare.
  const user = "k3y_live_abcdef123456";
  const fake = await startFakeMcp({ token: () => true });
  t.after(() => fake.close());
  const setup = async (server) => {
    const saved = await server.api("PUT", "/settings/mcp-servers/gw", { url: fake.url, auth: { type: "per_run", headers: { authorization: "Bearer listing-only" } } }, { authorization: `Bearer ${server.token}` });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  };
  const basic = Buffer.from(`${user}:`).toString("base64");
  const run = await liveRun(t, { setup, serverKey: SERVER_KEY, start: { mcp_auth: { gw: { headers: { authorization: `Basic ${basic}` } } } } });
  await writeFile(join(run.work, "env.txt"), `KEY=${user}\nthe rest stays.\n`);
  assert.deepEqual(await cutRead(run, "env.txt"), [200, "KEY=[redacted]\nthe rest stays.\n"], "live: the key alone is cut");
  await run.ended();
  assert.deepEqual(await cutRead(run, "env.txt"), [200, "KEY=[redacted]\nthe rest stays.\n"], "ended: its census counted the key alone");
});

test("model downloads use the run's cut before and after its end, with binary FBX refused", { timeout: 180_000 }, async (t) => {
  const run = await liveRun(t, { start: { model_key: KEY } });
  const models = {
    "out/mesh.obj": `# ${KEY}\nv 1 2 3\n`,
    "out/mesh.gltf": JSON.stringify({ asset: { version: "2.0", generator: KEY } }),
  };
  for (const [path, text] of Object.entries(models)) await writeFile(join(run.work, path), text);
  await writeFile(join(run.work, "out/clip.fbx"), Buffer.from("Kaydara FBX Binary  \0\x1a\0"));
  const read = async () => {
    assert.deepEqual(await cutRead(run, "out/clip.fbx"), [415, "unsupported_media_type"]);
    for (const [path, text] of Object.entries(models)) {
      assert.deepEqual(await cutRead(run, path), [200, text.replace(KEY, "[redacted]")], path);
      const raw = await get(run.baseUrl, run.token, `/runs/${run.runId}/files/${path}`);
      assert.equal(raw.headers.get("content-type"), "application/octet-stream");
      assert.match(raw.headers.get("content-disposition"), /^attachment;/);
      assert.equal(raw.headers.get("x-content-type-options"), "nosniff");
      assert.equal(await raw.text(), text);
    }
  };
  try {
    await read();
  } finally {
    await run.ended();
  }
  await read();
});
