// A person's message can hold secret-shaped values no one handed the server (an AWS secret key, a Stripe live key, a
// password typed in chat). The export and the share cut them with the scrubber (secret-cut.ts scrub); every other read
// of the person's words cuts them by the same scrubber: the Timeline's row for the message (summary and text, while the
// run is live and once it ended), the run's title on its view and in the run list, and its view's input, which is
// served whole or not at all, and a workflow's map item labels on its graph, read from its input. The model still gets
// the message exactly as typed, and the store keeps it so. Every value is synthetic, made fresh.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { readLaunchBody } from "../dist/run-launch.js";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { server } from "./custody-support.mjs";
import { agent, flowAgent, follow, scratch, serve } from "./support.mjs";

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
  // The export reads the run's words uncut by the person cut and cuts them itself: its cuts name the title's and the
  // message row's, which a share can restore, never a value already "[redacted]" before it.
  const cutAt = exported.body.cuts.map((cut) => cut.at);
  assert.ok(cutAt.some((at) => /title/.test(at)) && cutAt.some((at) => /^\/rows\//.test(at)), JSON.stringify(cutAt));

  const rows = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  const own = ownRows(rows);
  assert.equal(own.length, 1, JSON.stringify(rows.map((row) => row.kind)));
  for (const field of ["summary", "text"]) {
    assert.deepEqual(kept(own[0][field], p), [], `the row's ${field}: ${own[0][field]}`);
    assert.match(own[0][field], /\[redacted:[a-z0-9-]+\]/, own[0][field]);
  }
  // The words around the values stay: the row is cut, never dropped.
  assert.match(own[0].text, /^export AWS_SECRET_ACCESS_KEY=\[redacted:[a-z0-9-]+\] ; STRIPE_KEY=\[redacted:[a-z0-9-]+\] ; password: \[redacted:[a-z0-9-]+\] Hold on\. Record what you got in /, own[0].text);

  const view = (await api("GET", `/runs/${runId}`)).body;
  const listed = (await api("GET", "/runs?agent=pasted")).body.runs.find((run) => run.run_id === runId);
  assert.deepEqual({ view: kept(view.title, p), list: kept(listed.title, p) }, { view: [], list: [] }, `titles: ${view.title} | ${listed.title}`);
  assert.equal(view.title, listed.title);
  assert.match(view.title, /^export AWS_SECRET_ACCESS_KEY=\[redacted:/, view.title);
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

test("a workflow's map item labels, read from its input, hold none of a person's secret-shaped values on its graph; the export, which scrubs them itself, holds none either", { timeout: 120_000 }, async (t) => {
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
  assert.match(items[0].label, /^export AWS_SECRET_ACCESS_KEY=\[redacted:[a-z0-9-]+\] ; STRIPE_KEY=\[redacted:[a-z0-9-]+\] ; password: \[redacted:[a-z0-9-]+\] Hold on\.$/, items[0].label);
  assert.equal(items[1].label, "a plain item");
  assert.deepEqual(kept(JSON.stringify(graph.body.nodes), p), [], "no node holds one");
  const exported = await s.api("GET", `/runs/${runId}/export`);
  assert.equal(exported.status, 200, JSON.stringify(exported.body).slice(0, 300));
  assert.deepEqual(kept(JSON.stringify(exported.body), p), [], "the export cuts every one");
  assert.ok(exported.body.cuts.some((cut) => /^\/graph\/.*label/.test(cut.at)), JSON.stringify(exported.body.cuts.map((cut) => cut.at)));
});
