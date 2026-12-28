// An ended run's answers kept in memory (kept-answers.ts): GET /runs/{id}, its timeline and its usage, read again with
// nothing changed, read no journal and render nothing. These pin that, and what a kept answer must never do:
// - outlive what it was built from: a secret saved or rotated, an archive, a run continued, a cost stored late;
// - be served past an access check: a purged run, another workspace's run;
// - grow past its bounds.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { end, seedRun as endedRun, served, workOf } from "./read-work.mjs";
import { storeOn } from "./store-helpers.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { follow, serve, startRun } from "./support.mjs";

const { KeptAnswers, keptBudget } = await import("../dist/kept-answers.js");
const { forgetServed } = await import("../dist/store-view.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");

const ROOT = 1;
// Plain words no secret shape takes, so only a value the server holds cuts them: fake canaries, never a key.
const FIRST = ["violet", "harbor", "teaspoon", "meadow"].join("-");
const SECOND = ["copper", "lantern", "orchard", "pebble"].join("-");
const READS = ["", "/timeline", "/timeline?calls=whole", "/usage"];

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
  const usage = await workOf(store, async () => {
    assert.equal(JSON.parse(await get(api, "/runs/run-live/usage")).reason, "running");
    for (const id of ["no-such-run", "invalid%20id"]) assert.equal((await api("GET", `/runs/${id}/usage`)).status, 404);
  });
  assert.deepEqual(usage, { journals: 0, renders: 0 });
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
  const path = `/runs/${run.body.run_id}/usage`;
  assert.equal((await send("org:one", "GET", path)).body.reason, "running");
  assert.equal((await send("org:two", "GET", path)).status, 404);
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

test("plain and calls=whole pages kept from a shared view both follow its mark", { timeout: 30_000 }, async (t) => {
  const { runTimelines } = await import("../dist/run-reads-over-store.js");
  const id = "run-shared";
  const { store, kept } = await bounded(t, [id], 400_000);
  const release = Promise.withResolvers();
  let views = 0;
  const rows = [];
  const timelines = runTimelines({
    context: BACKGROUND_CONTEXT,
    async runView(from) {
      if (++views === 1) await release.promise;
      const state = await from.settings.get("view.mark");
      return { status: state, state, poll_after_ms: 0 };
    },
    async timelineRows(_store, _id, _context, calls) {
      rows.push(calls);
      return [];
    },
  });
  await store.settings.put("view.mark", "completed");
  // Hold the first view so both readers take the next one, each with its own rows.
  const first = timelines.page(store, id, 0, 0, 10);
  const read = async (calls, started) => JSON.parse(await kept.read(id, `timeline ${calls}`, async (from) => {
    started?.resolve();
    const body = await timelines.page(from.store, id, 0, 0, 10, calls);
    return { body, final: body.final };
  }));
  const plain = Promise.withResolvers();
  const whole = Promise.withResolvers();
  const one = read(false, plain);
  await plain.promise;
  const two = read(true, whole);
  await whole.promise;
  release.resolve();
  await first;
  assert.deepEqual([(await one).state, (await two).state], ["completed", "completed"]);
  assert.equal((await read(true)).state, "completed");
  assert.equal(views, 2);
  assert.deepEqual(rows, [false, false, true]);
  await store.settings.put("view.mark", "failed");
  assert.equal((await read(true)).state, "failed");
  assert.equal((await read(false)).state, "failed");
});

test("a live timeline reads its journal once for the view and once for the rows, including outstanding requests", async (t) => {
  const { api, store } = await served(t, { runner: false, listerIdleMs: Infinity });
  for (const id of ["no-such-run", "invalid%20id"]) {
    for (const suffix of ["", "?limit=0"]) assert.equal((await api("GET", `/runs/${id}/timeline${suffix}`)).status, 404);
  }
  const append = await endedRun(store, "live-page", { live: true, bigBytes: 200_000 });
  for (const suffix of ["", "?calls=whole"]) {
    const work = await workOf(store, async () => {
      const page = JSON.parse(await get(api, "/runs/live-page/timeline" + suffix));
      assert.equal(page.final, false);
      assert.deepEqual(page.in_flight, []);
      assert.ok(page.rows.some((row) => row.kind === "tool_result"));
    });
    assert.equal(work.journals, 2);
    await append();
  }
});

test("a model answer committed while the timeline renders is reflected in the page's in-flight list", async (t) => {
  const { api, store } = await served(t, { runner: false, listerIdleMs: Infinity });
  await endedRun(store, "other-run");
  const id = "live-booking";
  await store.runs.create({ id, agentId: "kept-agent", revisionId: "rev-kept-agent" }, { body: { input: { message: "Go." }, title: "Live", place: { mode: "runner" } } });
  const journal = store.journal(await store.claim(id, "runner-a", { leaseMs: 600_000 }));
  const entry = async (kind) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind, data: { turn: 1, model: "waiting-model" } } });
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await entry("runner.request")], BACKGROUND_CONTEXT);
  const page = async () => JSON.parse(await get(api, `/runs/${id}/timeline`));
  assert.deepEqual((await page()).in_flight.map((item) => item.name), ["waiting-model"]);

  // Commit after the rows' snapshot, before the page checks for outstanding requests.
  const { RowLog } = await import("../dist/rows.js");
  const prepare = RowLog.prepare;
  let answered = false;
  t.mock.method(RowLog, "prepare", async (...args) => {
    await commitWrites(journal, [await entry("runner.turn")], BACKGROUND_CONTEXT);
    answered = true;
    return prepare(...args);
  }, { times: 1 });
  const work = await workOf(store, async () => assert.deepEqual((await page()).in_flight, []));
  assert.ok(answered);
  assert.equal(work.journals, 3, "the changed head required a fresh scan");
});

test("trusted polls reuse an ended run without putting its scope into the shared answer", async t => {
  const { api, store } = await served(t, { runner: false });
  const host_scope = { source: "example", kind: "session", id: "opaque", version: "001" };
  await store.agents.create({ id: "a", name: "Example" }, { id: "v", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "scoped", agentId: "a", revisionId: "v" },
    { body: { input: {}, title: "Example", place: { mode: "runner" }, host_scope } });
  await end(store, "scoped");
  const path = "/runs/scoped";
  const read = async () => assert.deepEqual(JSON.parse(await get(api, path)).host_scope, host_scope);
  assert.ok((await workOf(store, read)).journals > 0);
  assert.deepEqual(await workOf(store, read), { journals: 0, renders: 0 });
  const delegated = await api("GET", path, undefined, { "agentrun-caller": "reader" });
  assert.equal(delegated.status, 200);
  assert.equal(Object.hasOwn(delegated.body, "host_scope"), false);
});

const PAID = 9001;
let rounds = 0;
/** Writes records of ended run `id`'s paid-tools session, which `open` starts, as a round that leaves the run's end as it
 *  was does: the run opened again, the records written under the new claim, and the run ended again at the same end time
 *  and the same cost. `records` are [kind, data]. */
async function lateRecords(store, id, records, { open = false } = {}) {
  const { endedAt, costUsd, summary } = await store.runs.get(id);
  const steer = await store.runs.reopen(id, { kind: "steer", body: { text: "Again.", message_id: `m-${++rounds}` } });
  const claim = await store.claim(id, "runner-late", { leaseMs: 600_000 });
  const journal = store.journal(claim);
  const writes = [];
  const entry = async (conversationId, kind, data) => writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
  if (open) {
    writes.push({ type: "conversation", value: { id: PAID } });
    await entry(ROOT, KINDS.sessionKey, { key: TOOL_SESSION, conversation: PAID });
  }
  for (const [kind, data] of records) await entry(PAID, kind, data);
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary, costUsd, endedAt }, { take: [steer.id] });
  const run = await store.runs.get(id);
  assert.deepEqual([run.state, run.endedAt, run.costUsd], ["ended", endedAt, costUsd], "the run's end stands as it was");
}
/** Paid call `turn`: its request and its booking at `usd` (null: of no known cost). `key`: the receipt a later
 *  correction names, where the booking is the most it can cost. */
const paidCall = (turn, usd, key) => [
  [RUNNER_RECORDS.request, { turn, model: "paid:search" }],
  [RUNNER_RECORDS.turn, { turn, usd, ...(key ? { awaitingCharge: { key, ceilingUsd: usd } } : {}) }],
];
// A window that holds every run here and does not move between two reads.
const BY_METER = "/usage?group_by=meter&from=2000-01-01&to=2100-01-01";
const byMeter = async (api) => JSON.parse(await get(api, BY_METER));
/** The answer's lines as {name: dollars}, to six places. */
const dollars = (answer) => Object.fromEntries(answer.lines.map((line) => [line.meter, Number(line.usd.toFixed(6))]));
const addsUp = (answer) => {
  assert.ok(answer.lines.every((line) => line.usd >= 0), `a line below zero: ${JSON.stringify(answer.lines)}`);
  assert.equal(answer.lines.reduce((sum, line) => sum + line.usd, 0).toFixed(6), answer.total_usd.toFixed(6), "the lines add up to the total");
};

test("/usage: a paid call booked after an ended run's end is in the next answer, in its own line", async (t) => {
  await serverStoreOnTarget();
  const { api, store } = await served(t, { runner: false });
  const id = await endedRun(store, "run-late-charge");
  assert.deepEqual(dollars(await byMeter(api)), { tokens: 0.01 });
  await lateRecords(store, id, paidCall(1, 0.004), { open: true });
  const after = await byMeter(api);
  assert.deepEqual(dollars(after), { tokens: 0.006, tools: 0.004 });
  addsUp(after);
});

test("/usage: an ended run's charge corrected to zero after it was read leaves the lines of what is left", async (t) => {
  await serverStoreOnTarget();
  const { api, store } = await served(t, { runner: false });
  const id = await endedRun(store, "run-corrected");
  await lateRecords(store, id, [...paidCall(1, 0.004, "receipt-1"), ...paidCall(2, 0.002)], { open: true });
  assert.deepEqual(dollars(await byMeter(api)), { tokens: 0.004, tools: 0.006 });
  await lateRecords(store, id, [["runner.charge", { turn: 1, key: "receipt-1", usd: 0 }]]);
  const after = await byMeter(api);
  assert.deepEqual(dollars(after), { tokens: 0.008, tools: 0.002 });
  addsUp(after);
});

test("/usage: an ended run that did not change is answered from what is kept, its journal not read", async (t) => {
  await serverStoreOnTarget();
  const { api, store } = await served(t, { runner: false });
  await endedRun(store, "run-unchanged");
  let first;
  const built = await workOf(store, async () => (first = await get(api, BY_METER)));
  assert.ok(built.journals > 0, "the first answer is read from the journal");
  const again = await workOf(store, async () => assert.equal(await get(api, BY_METER), first));
  assert.equal(again.journals, 0);
});

test("/usage: a cost that became unknown after an ended run's end shows as unknown", async (t) => {
  await serverStoreOnTarget();
  const { api, store } = await served(t, { runner: false });
  const id = await endedRun(store, "run-unknown");
  await lateRecords(store, id, paidCall(1, 0.004), { open: true });
  const before = await byMeter(api);
  assert.deepEqual(before.lines.map((line) => line.unpriced_runs), [0, 0]);
  await lateRecords(store, id, paidCall(2, null));
  const after = await byMeter(api);
  // As a server that kept nothing answers it: the tools line unknown with its known part, and so the rest.
  assert.deepEqual(after.lines.map((line) => [line.meter, line.usd, line.unpriced_runs]), [["tokens", 0, 1], ["tools", 0.004, 1]]);
});
