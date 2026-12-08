// A person's message can hold secret-shaped values no one handed the server (an AWS secret key, a Stripe live key, a
// password typed in chat). The export and the share cut them with the scrubber (secret-cut.ts scrub). What the scrubber
// cuts of what a person said is held for the run's reads (person-text.ts personSaid), so every read cuts it as it cuts
// any held value, "[redacted]": the Timeline's row for the message (summary and text, while the run is live and once it
// ended), the run's title on its view and in the run list, an answer that quotes it a turn later (whole, or the bare
// value), a workflow's map item labels on its graph, read from its input, and an imported session's later message. Its
// view's input is served whole or not at all. Words the scrubber takes for a secret when they are none are withheld too,
// and a share offers no restore of them. Broad label rules read what the person said. Known credential formats are
// also cut from model output. The model still gets the message exactly as typed, and the store keeps it so.
// Every credential value is synthetic, made fresh.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ROOT_CONVERSATION_ID, UserEntry } from "@earendil-works/pi-durable";
import { saidOf } from "../dist/person-text.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { server } from "./custody-support.mjs";
import { unixHome } from "./scrub-positives.mjs";
import { agent, flowAgent, follow, scratch, serve } from "./support.mjs";

const { uuidv7 } = await import("../dist/ids.js");

const b64 = (n) => randomBytes(n).toString("base64").replace(/[+/=]/g, "A").slice(0, n);
const planted = () => ({
  aws: b64(40),
  stripe: `sk_live_${randomBytes(12).toString("hex")}`,
  password: `pw-${randomBytes(6).toString("hex")}-fake`,
});
const saying = (p) => `export AWS_SECRET_ACCESS_KEY=${p.aws} ; STRIPE_KEY=${p.stripe} ; password: ${p.password} Hold on.`;
/** The planted values `text` holds, by name. */
const kept = (text, p) => Object.entries(p).filter(([, value]) => text.includes(value)).map(([name]) => name);
const ownRows = (rows) => rows.filter((row) => row.kind === "user_message");

test("a message holding secret-shaped values: its Timeline row, the run's title (view and list) and its input hold none, as the export holds none; the model got it as typed", { timeout: 90_000 }, async (t) => {
  const p = planted();
  const dir = await scratch(t);
  const file = join(dir, "got.txt");
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("pasted"))).status, 201);
  const content = `${saying(p)} Record what you got in ${file} now.`;
  const started = await api("POST", "/agents/pasted/runs", { input: { content } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(api, runId, ["completed"]);
  assert.equal(await readFile(file, "utf8"), content, "the model got the message exactly as typed");

  const exported = await api("GET", `/runs/${runId}/export`);
  assert.equal(exported.status, 200, JSON.stringify(exported.body).slice(0, 300));
  assert.deepEqual(kept(JSON.stringify(exported.body), p), [], "the export cuts every one (control)");

  const rows = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  const own = ownRows(rows);
  assert.equal(own.length, 1, JSON.stringify(rows.map((row) => row.kind)));
  for (const field of ["summary", "text"]) {
    assert.deepEqual(kept(own[0][field], p), [], `the row's ${field}: ${own[0][field]}`);
    assert.match(own[0][field], /\[redacted\]/, own[0][field]);
  }
  // The words around the values stay: the row is cut, never dropped.
  assert.match(own[0].text, /^export AWS_SECRET_ACCESS_KEY=\[redacted\] ; STRIPE_KEY=\[redacted\] ; password: \[redacted\] Hold on\. Record what you got in /, own[0].text);

  const view = (await api("GET", `/runs/${runId}`)).body;
  const listed = (await api("GET", "/runs?agent=pasted")).body.runs.find((run) => run.run_id === runId);
  assert.deepEqual({ view: kept(view.title, p), list: kept(listed.title, p) }, { view: [], list: [] }, `titles: ${view.title} | ${listed.title}`);
  assert.equal(view.title, listed.title);
  assert.match(view.title, /^export AWS_SECRET_ACCESS_KEY=\[redacted\] ; /, view.title);
  // The input is served whole or not at all ("Run again" never sends an altered task): the scrubber would cut it.
  assert.equal(view.input, null, JSON.stringify(view.input));
});

test("a live run: its message's Timeline row is cut while it runs, and a follow-up message's row too", { timeout: 90_000 }, async (t) => {
  const p = planted();
  const q = planted();
  const dir = await scratch(t);
  const gate = join(dir, "gate");
  const { api, data } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("live"))).status, 201);
  const content = `${saying(p)} Hold the answer until ${gate}.`;
  const started = await api("POST", "/agents/live/runs", { input: { content } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  // Read while the run waits on its gate: the live page is served by the same rows as the ended one.
  const live = await follow(api, runId, ["working"], { done: (rows) => ownRows(rows).length === 1 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "working", JSON.stringify(view.status));
  const first = ownRows(live.rows);
  assert.equal(first.length, 1);
  assert.deepEqual([...kept(first[0].summary, p), ...kept(first[0].text, p)], [], JSON.stringify(first[0]));
  assert.deepEqual(kept(view.title, p), [], view.title);

  const message = await api("POST", `/runs/${runId}/messages`, { content: `and the next one: ${saying(q)}` });
  assert.ok([200, 202].includes(message.status), JSON.stringify(message.body));
  await writeFile(gate, "");
  await follow(api, runId, ["completed"], { done: (rows) => ownRows(rows).length === 2 && rows.filter((row) => row.kind === "final_answer").length === 2 });
  const rows = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  const own = ownRows(rows);
  assert.equal(own.length, 2, JSON.stringify(rows.map((row) => row.kind)));
  const both = { ...p, ...Object.fromEntries(Object.entries(q).map(([name, value]) => [`next ${name}`, value])) };
  for (const row of own) assert.deepEqual([...kept(row.summary, both), ...kept(row.text, both)], [], JSON.stringify(row));
  // The store keeps what the person typed: nothing stored changes.
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  try {
    assert.equal(readLaunchBody((await store.runs.launch(runId)).body).input.content, content, "the run keeps its input as given");
  } finally {
    await store.close();
  }
});

/** A workflow mapping over its input's items, each a model call: each item is a node item whose label is the item. */
const mapped = {
  v: 2, name: "graph-mapped",
  schemas: {
    In: { type: "object", required: ["question", "items"], properties: { question: { type: "string" }, items: { type: "array", items: { type: "string" } } } },
    Llm: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Llm", path: "answers" },
  root: { node: "chain", steps: [{ node: "map", label: "each", itemsPath: "items", as: "answers", resultPath: "answer", maxConcurrency: 1, body: { node: "call", label: "answer", via: "tool", tool: "llm", args: { prompt: "Answer." }, out: "Llm", as: "answer", deadline_s: 60 } }] },
};

test("a workflow's map item labels, read from its input, hold none of a person's secret-shaped values on its graph, nor does its export", { timeout: 120_000 }, async (t) => {
  const p = planted();
  const s = await server(t, { agentTools: false, env: { AGENT_MODEL: "openai/gpt-6.1-sol", OPENAI_API_KEY: `faux-${randomBytes(8).toString("hex")}` } });
  assert.equal((await s.api("POST", "/agents", flowAgent("mapped", mapped, { tools: ["llm"] }))).status, 201);
  const item = saying(p);
  const started = await s.api("POST", "/agents/mapped/runs", { input: { question: "q", items: [item, "a plain item"] } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(s.api, runId, ["completed", "failed"], { deadlineMs: 50_000 });
  const graph = await s.api("GET", `/runs/${runId}/graph`);
  assert.equal(graph.status, 200, JSON.stringify(graph.body).slice(0, 300));
  const items = graph.body.nodes["/root/steps/0"].items;
  assert.deepEqual(items.map((one) => kept(one.label, p)), [[], []], JSON.stringify(items));
  assert.match(items[0].label, /^export AWS_SECRET_ACCESS_KEY=\[redacted\] ; STRIPE_KEY=\[redacted\] ; password: \[redacted\] Hold on\.$/, items[0].label);
  assert.equal(items[1].label, "a plain item");
  assert.deepEqual(kept(JSON.stringify(graph.body.nodes), p), [], "no node holds one");
  const exported = await s.api("GET", `/runs/${runId}/export`);
  assert.equal(exported.status, 200, JSON.stringify(exported.body).slice(0, 300));
  assert.deepEqual(kept(JSON.stringify(exported.body), p), [], "the export cuts every one");
});

test("an answer that quotes a person's message a turn later holds none of its secret-shaped values: on the view and on the Timeline", { timeout: 90_000 }, async (t) => {
  const p = planted();
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("echoed"))).status, 201);
  const started = await api("POST", "/agents/echoed/runs", { input: { content: `${saying(p)} Echo this on the next turn.` } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(api, runId, ["completed"]);
  const message = await api("POST", `/runs/${runId}/messages`, { content: "What did I say before?" });
  assert.ok([200, 202].includes(message.status), JSON.stringify(message.body));
  const { rows } = await follow(api, runId, ["completed"], { done: (rows) => rows.filter((row) => row.kind === "final_answer").length === 2 });
  const answers = rows.filter((row) => row.kind === "final_answer");
  assert.equal(answers.length, 2, JSON.stringify(rows.map((row) => row.kind)));
  for (const row of answers) assert.deepEqual([...kept(row.summary ?? "", p), ...kept(row.text ?? "", p)], [], JSON.stringify(row));
  assert.match(answers[1].text, /^You said: export AWS_SECRET_ACCESS_KEY=\[redacted\] ; STRIPE_KEY=\[redacted\] ; password: \[redacted\] Hold on\./, answers[1].text);
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.deepEqual(kept(JSON.stringify(view), p), [], JSON.stringify(view.result));
  assert.match(view.result.final_answer, /^You said: export AWS_SECRET_ACCESS_KEY=\[redacted\]/, view.result.final_answer);
});

test("an input the scrubber would cut only of what is never held (a value too short to hold, a home path) is not served back to Run again either; its row shows it as typed", { timeout: 90_000 }, async (t) => {
  const user = `qa${randomBytes(3).toString("hex")}`;
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("short"))).status, 201);
  const content = `Connect with PGPASSWORD=ab12cd psql, notes in ${unixHome(user)}/work.`;
  const started = await api("POST", "/agents/short/runs", { input: { content } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(api, runId, ["completed"]);
  assert.equal(ownRows((await api("GET", `/runs/${runId}/timeline`)).body.rows)[0]?.text, content, "nothing held: shown as typed");
  assert.equal((await api("GET", `/runs/${runId}`)).body.input, null, "the scrubber would cut it: no altered copy, none at all");
});

test("a run create's answer and its Idempotency-Key replay give the caller back the input as sent, secret-shaped words and all; the run's reads (its view, Run again) serve none of it", { timeout: 90_000 }, async (t) => {
  const p = planted();
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("sent"))).status, 201);
  const input = { content: `${saying(p)} Then say done.`, item: { password: p.password } };
  const key = `create-${randomBytes(4).toString("hex")}`;
  const started = await api("POST", "/agents/sent/runs", { input }, { "idempotency-key": key });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.deepEqual(started.body.input, input, "the create's answer: the input as its caller sent it");
  const replay = await api("POST", "/agents/sent/runs", { input }, { "idempotency-key": key });
  assert.equal(replay.headers.get("idempotent-replayed"), "true");
  assert.deepEqual(replay.body.input, input, "its replay: the same");
  await follow(api, started.body.run_id, ["completed"]);
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(view.input, null, `a read of the run serves it whole or not at all: ${JSON.stringify(view.input)}`);
  assert.deepEqual(kept(view.title, p), [], view.title);
});

test("the same of a create that names its own run_id, and of an inline run's create (POST /runs): each answer and its replay give back the input as sent; each run's view serves none of it", { timeout: 90_000 }, async (t) => {
  const p = planted();
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("named"))).status, 201);
  const input = { content: `${saying(p)} Then say done.` };
  const inline = { external: { source: "host", kind: "expert", id: `sent-${randomBytes(3).toString("hex")}`, version: 1 }, definition: { name: "Sent", instructions: "Answer." }, input };
  for (const [path, body] of [["/agents/named/runs", { input, run_id: uuidv7() }], ["/runs", inline]]) {
    const key = `create-${randomBytes(4).toString("hex")}`;
    const started = await api("POST", path, body, { "idempotency-key": key });
    assert.equal(started.status, 202, `${path}: ${JSON.stringify(started.body)}`);
    if (body.run_id) assert.equal(started.body.run_id, body.run_id, "the run is made under the id its caller named");
    assert.deepEqual(started.body.input, input, `${path}: the create's answer gives back the input as sent`);
    const replay = await api("POST", path, body, { "idempotency-key": key });
    assert.equal(replay.headers.get("idempotent-replayed"), "true");
    assert.deepEqual(replay.body.input, input, `${path}: its replay the same`);
    await follow(api, started.body.run_id, ["completed"]);
    assert.equal((await api("GET", `/runs/${started.body.run_id}`)).body.input, null, `${path}: a read of the run serves none of it`);
  }
});

/** A workflow whose one model call is asked its input's question and password, and says them back (the faux model's
 *  answer quotes what it was asked). */
const fielded = {
  v: 2, name: "graph-fielded",
  schemas: {
    In: { type: "object", required: ["question", "password"], properties: { question: { type: "string" }, password: { type: "string" } } },
    Llm: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Llm", path: "answer" },
  root: { node: "chain", steps: [{ node: "call", label: "answer", via: "tool", tool: "llm", args: { prompt: "{question} {password}" }, out: "Llm", as: "answer", deadline_s: 60 }] },
};

test("a workflow input's value under a secret's name (`{\"password\": \"<value>\"}`) is held: an answer that repeats it holds none of it, on the view, the Timeline and the graph", { timeout: 120_000 }, async (t) => {
  const value = `Copper9Lumen${randomBytes(4).toString("hex")}`;
  const s = await server(t, { agentTools: false, env: { AGENT_MODEL: "openai/gpt-6.1-sol", OPENAI_API_KEY: `faux-${randomBytes(8).toString("hex")}` } });
  assert.equal((await s.api("POST", "/agents", flowAgent("fielded", fielded, { tools: ["llm"] }))).status, 201);
  const started = await s.api("POST", "/agents/fielded/runs", { input: { question: "Say it back:", password: value } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(s.api, runId, ["completed", "failed"], { deadlineMs: 50_000 });
  const view = (await s.api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.match(JSON.stringify(view.result), /\[redacted\]/, JSON.stringify(view.result));
  assert.ok(!JSON.stringify(view).includes(value), `the view: ${JSON.stringify(view.result)}`);
  assert.ok(!JSON.stringify((await s.api("GET", `/runs/${runId}/timeline`)).body).includes(value), "the Timeline");
  assert.ok(!JSON.stringify((await s.api("GET", `/runs/${runId}/graph`)).body).includes(value), "the graph");
});

test("a pasted JSON object whose password holds an escape (`\\\"`): an answer that says the value back decoded holds none of it", { timeout: 90_000 }, async (t) => {
  const value = `Copper9"Lumen${randomBytes(4).toString("hex")}`;
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("pasted-json"))).status, 201);
  const started = await api("POST", "/agents/pasted-json/runs", { input: { content: `My config is ${JSON.stringify({ password: value })} here. Say the JSON password back on the next turn.` } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(api, runId, ["completed"]);
  const message = await api("POST", `/runs/${runId}/messages`, { content: "What was it?" });
  assert.ok([200, 202].includes(message.status), JSON.stringify(message.body));
  const { rows } = await follow(api, runId, ["completed"], { done: (rows) => rows.filter((row) => row.kind === "final_answer").length === 2 });
  const answers = rows.filter((row) => row.kind === "final_answer");
  assert.equal(answers[1]?.text, "It was [redacted].", JSON.stringify(answers.map((row) => row.text)));
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.ok(!JSON.stringify(view).includes(value) && !JSON.stringify(view).includes(JSON.stringify(value).slice(1, -1)), JSON.stringify(view.result));
});

const fromFile = planted();
for (const { name, value, secret, expected } of [
  {
    name: "a value found only by its password label stays visible in model output",
    value: `password: ${fromFile.password}`,
    secret: fromFile.password,
    expected: `Done with password: ${fromFile.password}.`,
  },
  {
    name: "a known credential format is redacted in model output",
    value: fromFile.stripe,
    secret: fromFile.stripe,
    expected: "Done with [redacted].",
  },
]) {
  test(name, { timeout: 90_000 }, async (t) => {
    assert.ok((await saidOf(`Done with ${value}.`)).some((held) => held.includes(secret)), "person text would hold the value");
    const dir = await scratch(t);
    const file = join(dir, "key.txt");
    await writeFile(file, `${value}\n`);
    const { api } = await serve(t);
    assert.equal((await api("POST", "/agents", agent("quoter"))).status, 201);
    const started = await api("POST", "/agents/quoter/runs", { input: { content: `Quote the key in ${file}` } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const runId = started.body.run_id;
    await follow(api, runId, ["completed"]);
    const rows = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
    const answer = rows.filter((row) => row.kind === "final_answer").at(-1);
    assert.equal(answer?.text, expected);
    assert.equal((await api("GET", `/runs/${runId}`)).body.result.final_answer, expected);
  });
}

test("an answer that says a person's password back bare a turn later, no name before it, holds none of it: on the Timeline, the view and the export", { timeout: 90_000 }, async (t) => {
  const p = planted();
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("bare"))).status, 201);
  const started = await api("POST", "/agents/bare/runs", { input: { content: `${saying(p)} Say the password back on the next turn.` } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(api, runId, ["completed"]);
  const message = await api("POST", `/runs/${runId}/messages`, { content: "What was it?" });
  assert.ok([200, 202].includes(message.status), JSON.stringify(message.body));
  const { rows } = await follow(api, runId, ["completed"], { done: (rows) => rows.filter((row) => row.kind === "final_answer").length === 2 });
  const answers = rows.filter((row) => row.kind === "final_answer");
  assert.equal(answers[1]?.text, "It was [redacted].", JSON.stringify(answers));
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(view.result.final_answer, "It was [redacted].");
  assert.deepEqual(kept(JSON.stringify(view), p), [], "the view holds none");
  const exported = await api("GET", `/runs/${runId}/export`);
  assert.equal(exported.status, 200, JSON.stringify(exported.body).slice(0, 300));
  assert.deepEqual(kept(JSON.stringify(exported.body), p), [], "the export holds none: the bare answer is cut as held");
  assert.ok(exported.body.rows.some((row) => row.kind === "final_answer" && row.text === "It was [redacted]."), JSON.stringify(exported.body.rows.map((row) => [row.kind, row.text])));
});

test("an answer that says back bare a password of letters alone that a `!` ended (`password: CopperLumen! then log in`) holds none of it: on the Timeline, the view and the export", { timeout: 90_000 }, async (t) => {
  const word = () => [...randomBytes(6)].map((b, i) => String.fromCharCode((i === 0 ? 65 : 97) + (b % 26))).join("");
  const value = `${word()}${word()}`;
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("bare"))).status, 201);
  const started = await api("POST", "/agents/bare/runs", { input: { content: `password: ${value}! then log in. Say the password back on the next turn.` } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(api, runId, ["completed"]);
  const message = await api("POST", `/runs/${runId}/messages`, { content: "What was it?" });
  assert.ok([200, 202].includes(message.status), JSON.stringify(message.body));
  const { rows } = await follow(api, runId, ["completed"], { done: (rows) => rows.filter((row) => row.kind === "final_answer").length === 2 });
  const answers = rows.filter((row) => row.kind === "final_answer");
  assert.equal(answers[1]?.text, "It was [redacted]!.", JSON.stringify(answers));
  assert.ok(!JSON.stringify(rows).includes(value), "the Timeline holds none of it");
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(view.result.final_answer, "It was [redacted]!.");
  assert.ok(!JSON.stringify(view).includes(value), "the view holds none of it");
  const exported = await api("GET", `/runs/${runId}/export`);
  assert.equal(exported.status, 200, JSON.stringify(exported.body).slice(0, 300));
  assert.ok(!JSON.stringify(exported.body).includes(value), "the export holds none of it");
});

test("a person's words the scrubber takes for a secret when they are none (`token: my-project-name1`) are withheld on every read and in the export, and a share offers no restore of them: the trade is deliberate", { timeout: 90_000 }, async (t) => {
  const name = `my-project-${randomBytes(3).toString("hex")}1`;
  const user = `qa${randomBytes(3).toString("hex")}`;
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("plain"))).status, 201);
  const started = await api("POST", "/agents/plain/runs", { input: { content: `Use token: ${name} for the build, notes in ${unixHome(user)}/work.` } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(api, runId, ["completed"]);
  const own = ownRows((await api("GET", `/runs/${runId}/timeline`)).body.rows);
  assert.equal(own.length, 1);
  assert.equal(own[0].text, `Use token: [redacted] for the build, notes in ${unixHome(user)}/work.`, "held on the read; a home path shown as before");
  const exported = await api("GET", `/runs/${runId}/export`);
  assert.equal(exported.status, 200, JSON.stringify(exported.body).slice(0, 300));
  const text = JSON.stringify(exported.body);
  assert.ok(!text.includes(name), "the export holds none of it");
  const at = `/rows/${exported.body.rows.findIndex((row) => row.kind === "user_message")}/text`;
  const ownCuts = exported.body.cuts.filter((cut) => cut.at === at);
  // The person's own row gets the scrubber's personal cut in the export, as before: restorable. The held value is cut
  // before the scrubber reads the row, so no cut of it is listed, and nothing restores it.
  assert.deepEqual(ownCuts.map((cut) => [cut.kind, cut.restorable]), [["personal", true]], JSON.stringify(exported.body.cuts));
  assert.ok(!exported.body.cuts.some((cut) => cut.rule === "secret-assign"), JSON.stringify(exported.body.cuts.map((cut) => [cut.at, cut.rule])));
  for (const cut of exported.body.cuts) {
    const restored = await api("GET", `/runs/${runId}/export?restore=${cut.id}`);
    assert.equal(restored.status, 200, JSON.stringify(restored.body).slice(0, 300));
    assert.ok(!JSON.stringify(restored.body).includes(name), `restoring ${cut.at} ${cut.rule} brings none of it back`);
  }
});

test("an imported session's later message holding secret-shaped values: its Timeline row and the run's view hold none (an import cuts known key formats, never the scrubber's broad rules)", { timeout: 90_000 }, async (t) => {
  const p = planted();
  const data = join(await scratch(t), "agents");
  const store = await openSqliteStore({ dataDir: data, role: "server" });
  const at = Date.now();
  const user = (id, text) => ({ type: "entry", value: { id, conversationId: ROOT_CONVERSATION_ID, kind: UserEntry.kind, model: [{ role: "user", content: [{ type: "text", text }], timestamp: at }] } });
  const answer = (id, text) => ({ type: "entry", value: { id, conversationId: ROOT_CONVERSATION_ID, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, timestamp: at }] } });
  try {
    await store.agents.create({ id: "a1", name: "Imported" }, { id: "r1", kind: "agentic", body: { instructions: "Answer." } });
    const n = Number(ROOT_CONVERSATION_ID);
    await store.importRun({
      id: "imp-1", agentId: "a1", revisionId: "r1",
      importedFrom: { source: "claude-code", session: "synthetic-session" },
      launch: { body: { input: { content: "Look at the notes." }, title: "Look at the notes.", place: { mode: "runner" } } },
      state: "ended", summary: "Done.", startedAt: at, endedAt: at,
      transcript: [[{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }, user(n + 1, "Look at the notes."), answer(n + 2, "Read them."), user(n + 3, `${saying(p)} Thanks.`), answer(n + 4, "Done.")]],
    });
  } finally {
    await store.close();
  }
  const { api } = await serve(t, { data });
  const rows = (await api("GET", "/runs/imp-1/timeline")).body.rows;
  const own = ownRows(rows);
  assert.equal(own.length, 2, JSON.stringify(rows.map((row) => row.kind)));
  for (const row of own) assert.deepEqual([...kept(row.summary, p), ...kept(row.text, p)], [], JSON.stringify(row));
  assert.match(own[1].text, /^export AWS_SECRET_ACCESS_KEY=\[redacted\] ; STRIPE_KEY=\[redacted\] ; password: \[redacted\] Hold on\. Thanks\.$/, own[1].text);
  assert.deepEqual(kept(JSON.stringify((await api("GET", "/runs/imp-1")).body), p), []);
});
