// An ended run's answers kept in memory (kept-answers.ts): GET /runs/{id}, its timeline and its usage, read again with
// nothing changed, read no journal and render nothing. These pin that, and what a kept answer must never do:
// - outlive what it was built from: a secret saved or rotated, an archive, a run continued, a cost stored late;
// - be served past an access check: a purged run, another workspace's run;
// - grow past its bounds.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { storeOn } from "./store-helpers.mjs";
import { follow, serve, startRun } from "./support.mjs";

const { timelineRenders } = await import("../dist/store-reads/journal.js");
const { KeptAnswers, keptBudget } = await import("../dist/kept-answers.js");
const { forgetServed } = await import("../dist/store-view.js");

const ROOT = 1;
const AT = Date.UTC(2026, 0, 2);
// Plain words no secret shape takes, so only a value the server holds cuts them: fake canaries, never a key.
const FIRST = ["violet", "harbor", "teaspoon", "meadow"].join("-");
const SECOND = ["copper", "lantern", "orchard", "pebble"].join("-");
const READS = ["", "/timeline", "/timeline?calls=whole", "/usage"];

/** Run `id` of agent `agentId`, ended, its journal `pairs` tool calls, the last with a result of `bigBytes`. */
async function endedRun(store, id, { agentId = "kept-agent", pairs = 1, bigBytes = 0, answer = "Done.", costUsd = 0.01, ...more } = {}) {
  if (!(await store.agents.get(agentId))) await store.agents.create({ id: agentId, name: agentId }, { id: `rev-${agentId}`, kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id, agentId, revisionId: `rev-${agentId}` }, { body: { input: { message: "Go." }, title: "Kept", place: { mode: "runner" } } });
  return end(store, id, { pairs, bigBytes, answer, costUsd, ...more });
}

async function end(store, id, { pairs = 1, bigBytes = 0, answer = "Done.", costUsd = 0.01, ...more } = {}) {
  const usage = "usage" in more ? more.usage : { cost: { total: 0.01 } };
  const claim = await store.claim(id, "runner-a", { leaseMs: 600_000 });
  const journal = store.journal(claim);
  const entry = async (kind, message) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind, model: [{ ...message, timestamp: AT }] } });
  let writes = [{ type: "conversation", value: { id: ROOT } }, await entry("pi.user", { role: "user", content: "Go." })];
  for (let n = 1; n <= pairs; n++) {
    writes.push(await entry("pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: `c${n}`, name: "bash", arguments: { command: `cat ${n}` } }], usage: { cost: { total: 0 } } }));
    writes.push(await entry("pi.tool-result", { role: "toolResult", toolCallId: `c${n}`, toolName: "bash", content: [{ type: "text", text: n === pairs && bigBytes ? "line of output\n".repeat(Math.ceil(bigBytes / 15)) : "ok" }], isError: false }));
    if (writes.length >= 1_000) await commitWrites(journal, writes.splice(0), BACKGROUND_CONTEXT);
  }
  writes.push(await entry("pi.assistant", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: answer }], ...(usage ? { usage } : {}) }));
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: answer, costUsd, endedAt: AT + 1_000 });
  return id;
}

/** The requests a server served() answers, each in this context from its start to its end: what a request does, and only
 *  that. The server also reads an ended run on its own, in the background and at its own pace: its listing (run-listing.ts,
 *  built from its view once the end's write moved its mark, as late as the lister's next pass) and its end's notice
 *  (server.ts tellEnd). Those are no read of the run, so workOf counts none of them. */
const requests = new AsyncLocalStorage();

/** A test's server whose listener runs each request in `requests`. */
async function served(t, options) {
  const listener = createServer();
  const emit = listener.emit;
  listener.emit = function (event, ...args) {
    return event === "request" ? requests.run(true, () => emit.call(this, event, ...args)) : emit.call(this, event, ...args);
  };
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve)); // key-gate: loopback-rule the test's own loopback listener
  t.after(() => new Promise((resolve) => (listener.listening ? listener.close(() => resolve()) : resolve())));
  return serve(t, { ...options, listener });
}

/** What `run`'s requests to a served() server read of any journal and rendered, of every store in this process. */
async function workOf(store, run) {
  const proto = Object.getPrototypeOf(store);
  const readJournal = proto.readJournal;
  assert.equal(typeof readJournal, "function", "the store's class reads journals");
  const work = { journals: 0, renders: 0 };
  proto.readJournal = function (...args) {
    if (requests.getStore()) work.journals++;
    return readJournal.apply(this, args);
  };
  timelineRenders.seen = () => requests.getStore() && work.renders++;
  try {
    await run(work);
  } finally {
    proto.readJournal = readJournal;
    timelineRenders.seen = undefined;
  }
  return work;
}

const get = async (api, path) => {
  const answer = await api("GET", path);
  assert.equal(answer.status, 200, `GET ${path}: ${answer.status} ${JSON.stringify(answer.body).slice(0, 400)}`);
  return JSON.stringify(answer.body);
};
/** Each of run `id`'s answers read twice, so that what can be kept is. */
async function warm(api, id) {
  const first = [];
  for (const read of READS) first.push(await get(api, `/runs/${id}${read}`));
  for (const [at, read] of READS.entries()) assert.equal(await get(api, `/runs/${id}${read}`), first[at], `${read || "the run"} read again`);
  return first;
}

for (const [name, shape] of [["a short run", {}], ["a run of 20,000 entries and a 20 MB tool result", { pairs: 10_000, bigBytes: 20_000_000 }]]) {
  test(`${name}, ended: 100 reads of it, its timeline and its usage read its journal and render it for the first alone`, { timeout: 300_000 }, async (t) => {
    const { api, store } = await served(t, { runner: false });
    const id = "run-kept";
    // The server's own reads of it (its listing, its end's notice) are no request's: workOf counts the requests' alone.
    await endedRun(store, id, shape);
    for (const read of READS) {
      let first;
      const built = await workOf(store, async () => (first = await get(api, `/runs/${id}${read}`)));
      assert.ok(built.journals > 0, `${read || "the run"}: the first read is built from the journal`);
      const again = await workOf(store, async () => {
        for (let n = 0; n < 99; n++) assert.equal(await get(api, `/runs/${id}${read}`), first);
      });
      assert.deepEqual(again, { journals: 0, renders: 0 }, `${read || "the run"}: the 99 after it`);
    }
  });
}

test("a run still at work is read as before: every read reads its journal", async (t) => {
  const { api, store } = await served(t, { runner: false });
  await endedRun(store, "run-other");
  await store.runs.create({ id: "run-live", agentId: "kept-agent", revisionId: "rev-kept-agent" }, { body: { input: { message: "Go." }, title: "Live", place: { mode: "runner" } } });
  const journal = store.journal(await store.claim("run-live", "runner-a", { leaseMs: 600_000 }));
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }], BACKGROUND_CONTEXT);
  const { journals } = await workOf(store, async () => {
    for (let n = 0; n < 5; n++) await get(api, "/runs/run-live");
  });
  assert.ok(journals >= 5, `${journals} journal reads`);
});

test("a secret saved since, and the one it is rotated to, are cut from the very next read", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  const id = await endedRun(store, "run-kept", { answer: `It answered as ${FIRST}, then as ${SECOND}.` });
  const before = await warm(api, id);
  assert.ok(before[0].includes(FIRST) && before[1].includes(SECOND), "neither is held yet");
  for (const [value, gone] of [[FIRST, [FIRST]], [SECOND, [SECOND]]]) {
    assert.equal((await api("PUT", "/settings/tool-keys/openrouter", { values: { OPENROUTER_API_KEY: value } })).status, 204);
    for (const read of READS) {
      const text = await get(api, `/runs/${id}${read}`);
      for (const word of gone) assert.ok(!text.includes(word), `${read || "the run"} shows no ${word}`);
    }
    await warm(api, id);
  }
});

test("a purged run answers 410 on its first read after the purge, its usage as the purge kept it", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  const id = await endedRun(store, "run-kept");
  const usage = JSON.parse((await warm(api, id))[3]);
  assert.equal((await api("DELETE", `/runs/${id}`)).status, 204);
  for (const read of READS.slice(0, 3)) {
    const answer = await api("GET", `/runs/${id}${read}`);
    assert.deepEqual([answer.status, answer.body.error?.code], [410, "purged"], read);
  }
  const { purged, purged_at, ...kept } = (await api("GET", `/runs/${id}/usage`)).body;
  assert.equal(purged, true);
  assert.deepEqual(kept, usage);
});

test("an archive and an unarchive, of the run and of its agent, show on the next read", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  const id = await endedRun(store, "run-kept");
  const archivedAt = async () => JSON.parse(await get(api, `/runs/${id}`)).archived_at;
  await warm(api, id);
  for (const path of [`/runs/${id}`, "/agents/kept-agent"]) {
    assert.equal((await api("POST", `${path}/archive`)).status, 200);
    const archived = await archivedAt();
    if (path.startsWith("/runs")) assert.notEqual(archived, null, "the run's own archive");
    await warm(api, id);
    assert.equal((await api("POST", `${path}/unarchive`)).status, 200);
    assert.equal(await archivedAt(), null, `${path} unarchived`);
    await warm(api, id);
  }
});

test("a cost stored after the run's end (a late answer's, by any process) shows on the next read", async (t) => {
  const { api, store } = await served(t, { runner: false });
  // Its model answered with no cost and its end stored none, so no read can tell what it cost.
  const id = await endedRun(store, "run-kept", { pairs: 0, costUsd: null, usage: undefined });
  const cost = async () => JSON.parse(await get(api, `/runs/${id}`)).cost.usd;
  await warm(api, id);
  assert.deepEqual((await workOf(store, cost)).journals, 0, "kept");
  assert.notEqual(await cost(), 0.75);
  const row = await store.runs.get(id);
  assert.equal(await store.runs.healCost(id, { epoch: row.epoch, endedAt: row.endedAt }, { costUsd: 0.75, costUpperBound: false }), true);
  assert.equal(await cost(), 0.75);
});

test("a run continued after its end reads as at work, then with its new answer", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  const { run_id: id } = await startRun(api, "calc", "What is six times seven?");
  await follow(api, id, ["completed"]);
  const before = await warm(api, id);
  const sent = await api("POST", `/runs/${id}/messages`, { content: "And six times eight?" });
  assert.ok(sent.status < 300, JSON.stringify(sent.body));
  assert.notEqual(JSON.parse(await get(api, `/runs/${id}`)).status, undefined);
  await follow(api, id, ["completed"]);
  const after = await warm(api, id);
  assert.ok(JSON.parse(after[1]).rows.length > JSON.parse(before[1]).rows.length, "the timeline has the new turn");
  assert.notEqual(after[0], before[0]);
});

test("a run kept for its workspace is a missing run to another", async (t) => {
  const scoped = randomBytes(24).toString("hex");
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token: scoped }], workspaceTokens: ["v2"] });
  const send = async (workspace, method, path, body) => {
    const res = await fetch(`${server.url}/v2${path}`, { method, headers: { authorization: `Bearer ${scoped}`, "agentrun-workspace": workspace, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
  };
  const made = await send("org:one", "POST", "/agents", { definition: { version: 1, name: "One", instructions: "Answer.", skills: [], tools: [] } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await send("org:one", "POST", `/agents/${made.body.agent_id}/runs`, { input: { content: "Hello." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = await end(server.store, run.body.run_id);
  for (const read of READS) {
    for (let n = 0; n < 3; n++) assert.equal((await send("org:one", "GET", `/runs/${id}${read}`)).status, 200, read);
    const other = await send("org:two", "GET", `/runs/${id}${read}`);
    assert.deepEqual([other.status, other.body.error?.code], [404, "not_found"], read);
  }
});

/** Kept answers over a store of runs `ids`, within `bytes`; `read` answers whether it built. */
async function bounded(t, ids, bytes) {
  const { store } = await storeOn(t);
  for (const id of ids) await endedRun(store, id, { pairs: 0 });
  const was = keptBudget.bytes;
  keptBudget.bytes = bytes;
  t.after(() => (keptBudget.bytes = was));
  const kept = new KeptAnswers({ store, serverSecrets: () => [] }, (sources) => sources);
  const read = async (id, key, size, during = async () => {}) => {
    let built = false;
    await kept.read(id, key, async (from) => {
      built = true;
      await during(from);
      return { body: "x".repeat(size), final: true };
    });
    return built;
  };
  return { store, kept, read };
}

test("kept answers stay within their bound: the runs read least lately go first, one run never takes the others' room, and an answer past a run's share is not kept", async (t) => {
  const ids = Array.from({ length: 8 }, (_, n) => `run-${n}`);
  const { kept, read } = await bounded(t, ids, 400_000);
  assert.equal(await read("run-0", "huge", 150_000), true);
  assert.equal(await read("run-0", "huge", 150_000), true, "more than a quarter of the bound: built each time");
  assert.equal(kept.bytes, 0);
  await read("run-1", "view", 50_000);
  for (let n = 0; n < 50; n++) await read("run-0", `page ${n}`, 30_000);
  assert.equal(await read("run-1", "view", 50_000), false, "a run read at 50 cursors dropped its own pages alone");
  assert.ok(kept.bytes <= 160_000, `${kept.bytes} bytes`);
  for (const id of ids) {
    await read(id, "view", 90_000);
    assert.ok(kept.bytes <= 400_000, `${kept.bytes} bytes`);
  }
  assert.equal(await read("run-7", "view", 90_000), false, "the last one read is kept");
  assert.equal(await read("run-1", "view", 90_000), true, "the one read least lately went");
});

test("an answer is not kept when its build wrote, read what is never asked again, or outlived its run's purge", async (t) => {
  const { store, kept, read } = await bounded(t, ["run-0"], 400_000);
  await read("run-0", "wrote", 10, (from) => from.store.settings.put("kept.test", 1));
  await read("run-0", "unlisted", 10, (from) => from.store.mcp.servers());
  await read("run-0", "purged", 10, async () => void forgetServed(store, "run-0"));
  assert.equal(kept.bytes, 0);
  await read("run-0", "setting", 10, (from) => from.store.settings.get("kept.test"));
  assert.equal(await read("run-0", "setting", 10), false);
  await store.settings.put("kept.test", 2);
  assert.equal(await read("run-0", "setting", 10), true, "a setting it was built from moved");
});
