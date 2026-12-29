// One build of an ended run's timeline makes the pages after the one asked for too (KeptAnswers' Built.ahead), so a reader
// that follows next_after builds once. These pin that such a page is byte for byte the page its own build gives, that it
// never outlives what it was made from or is given past an access check, that it takes no other answer's room, and what
// the log says of an answer that was not kept.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { end, seedRun, served, workOf } from "./read-work.mjs";
import { storeOn } from "./store-helpers.mjs";
import { follow, serve, startRun } from "./support.mjs";

const { KeptAnswers, keptBudget } = await import("../dist/kept-answers.js");
const { forgetServed } = await import("../dist/store-view.js");
const { pointerHash, saveSignIn } = await import("../dist/sign-ins-store.js");
const { bootSealKey } = await import("../dist/seal-key.js");
const { ChangeClock, RowLog } = await import("../dist/rows.js");

// Plain words no secret shape takes, so only a value the server holds cuts them: a fake canary, never a key.
const WORD = ["violet", "harbor", "teaspoon", "meadow"].join("-");

const text = async (api, path) => {
  const answer = await api("GET", path);
  assert.equal(answer.status, 200, `GET ${path}: ${answer.status} ${JSON.stringify(answer.body).slice(0, 400)}`);
  return JSON.stringify(answer.body);
};
const pathOf = (id, after, more = "") => `/runs/${id}/timeline?after=${after}${more}`;
/** Every page of run `id`, followed from the start. */
async function pages(api, id, more = "") {
  const all = [];
  for (let after = 0, has = true; has; ) {
    const page = await text(api, pathOf(id, after, more));
    all.push(page);
    ({ next_after: after, has_more: has } = JSON.parse(page));
    assert.ok(all.length < 500, "the pages end");
  }
  return all;
}
// The server's own kept answers, seen as it reads them: `asBuilt` answers each read from a build of its own, keeping
// nothing and given nothing kept, and `forget` drops what a run has there.
const servers = new Set();
const read = KeptAnswers.prototype.read;
let building = false;
KeptAnswers.prototype.read = async function (runId, key, build) {
  servers.add(this);
  return building ? Buffer.from(JSON.stringify((await build(this.sources)).body)) : read.call(this, runId, key, build);
};
const asBuilt = async (make) => {
  building = true;
  try {
    return await make();
  } finally {
    building = false;
  }
};
const forget = (id) => servers.forEach((kept) => kept.forget(id));
const heldBytes = () => [...servers].reduce((sum, kept) => sum + kept.bytes, 0);

const long = "A sentence of the answer, one of many. ".repeat(40);
for (const [shape, seed] of [
  ["one long turn", (store) => seedRun(store, "run-long", { pairs: 400 })],
  ["large outputs", (store) => seedRun(store, "run-large", { pairs: 60, bigBytes: 3_000_000, answer: long })],
]) for (const more of ["&limit=50", "&limit=50&calls=whole"]) {
  test(`${shape}${more}: every page as its own build gives it, all from one build`, async (t) => {
    const { api, store } = await served(t, { runner: false, listerIdleMs: Infinity });
    const id = await seed(store);
    let all;
    const work = await workOf(store, async () => (all = await pages(api, id, more)));
    assert.ok(all.length > 1, `${all.length} pages`);
    assert.equal(work.journals, 2, "the view's reading and the rows', once for all the pages");
    const own = await workOf(store, async () => assert.deepEqual(await asBuilt(() => pages(api, id, more)), all));
    assert.ok(own.journals >= 2 * all.length, "each a build of its own");
  });
}

test("many turns: every page as its own build gives it, all from one build", { timeout: 120_000 }, async (t) => {
  const { api, store } = await served(t);
  const { run_id: id } = await startRun(api, "calc", "What is six times seven?");
  await follow(api, id, ["completed"]);
  for (const n of [8, 9, 10]) {
    const sent = await api("POST", `/runs/${id}/messages`, { content: `And six times ${n}?` });
    assert.ok(sent.status < 300, JSON.stringify(sent.body));
    await follow(api, id, ["completed"]);
  }
  await pages(api, id, "&limit=2");
  forget(id);
  let all;
  const work = await workOf(store, async () => (all = await pages(api, id, "&limit=2")));
  assert.ok(all.length > 4, `${all.length} pages`);
  assert.equal(work.journals, 2);
  assert.deepEqual(await asBuilt(() => pages(api, id, "&limit=2")), all);

  // Its next message: the run is at work again, then its pages hold the new turn.
  await pages(api, id, "&limit=2");
  assert.ok((await api("POST", `/runs/${id}/messages`, { content: "And six times eleven?" })).status < 300);
  await follow(api, id, ["completed"]);
  const { next_after: second } = JSON.parse(all[0]);
  const now = await text(api, pathOf(id, second, "&limit=2"));
  assert.notEqual(now, all[1]);
  assert.equal(now, await asBuilt(() => text(api, pathOf(id, second, "&limit=2"))));
});

// Each happens after the first page was read and the rest were made ahead.
const row = async (store, id) => (({ epoch, endedAt }) => ({ epoch, endedAt }))(await store.runs.get(id));
for (const [what, { seed = {}, change, built = true, shows }] of Object.entries({
  "a key the server holds": {
    change: async ({ api }) => assert.equal((await api("PUT", "/settings/tool-keys/openrouter", { values: { OPENROUTER_API_KEY: WORD } })).status, 204),
    shows: (page, was) => assert.ok(JSON.stringify(was).includes(WORD) && !JSON.stringify(page).includes(WORD), "the value is cut"),
  },
  "a cost stored late": {
    seed: { costUsd: null, usage: undefined },
    change: async ({ store, id }) => assert.equal(await store.runs.healCost(id, await row(store, id), { costUsd: 0.75, costUpperBound: false }), true),
  },
  "an end repaired": {
    seed: { costUsd: null, usage: undefined },
    change: async ({ store, id }) => assert.equal((await store.runs.repairEnd(id, (await row(store, id)).epoch, { cost: { costUsd: 0.5, costUpperBound: false } })).cost, true),
  },
  "computer time booked": {
    built: false, // no part of a timeline page's cost
    change: async ({ store, id }) => {
      const startedAt = Date.now() - 100_000;
      await store.computerIntervals.opened({ runId: id, provider: "sample", providerId: "box", kind: "sandbox", startedAt, cpus: 1, memoryMb: 1024, gpuType: null, gpuCount: null, diskGb: null });
      await store.computerIntervals.ended("sample", "box", startedAt + 90_000);
    },
  },
})) {
  test(`${what} after the first page: the next is what its own build gives`, async (t) => {
    const { api, store } = await served(t, { runner: false, listerIdleMs: Infinity });
    const id = await seedRun(store, "run-ahead", { pairs: 30, answer: `It answered ${WORD}.`, ...seed });
    const all = await pages(api, id, "&limit=20");
    forget(id);
    await text(api, pathOf(id, 0, "&limit=20"));
    const last = JSON.parse(all.at(-2)).next_after;
    assert.equal((await workOf(store, () => text(api, pathOf(id, last, "&limit=20")))).journals, 0, "made ahead");
    await change({ api, store, id });
    let next;
    const { journals } = await workOf(store, async () => (next = await text(api, pathOf(id, last, "&limit=20"))));
    if (built) assert.ok(journals > 0, "the page made ahead no longer stands");
    assert.equal(next, await asBuilt(() => text(api, pathOf(id, last, "&limit=20"))));
    shows?.(JSON.parse(next), JSON.parse(all.at(-1)));
  });
}

test("the sign-in a run was handed, replaced after the first page: the next still cuts it, as its own build does", async (t) => {
  const { api, store, data } = await served(t, { runner: false, listerIdleMs: Infinity });
  const id = "run-handed";
  const { key } = await bootSealKey(store, data);
  const save = (pointer) => saveSignIn(store, key, { agentId: "kept-agent", provider: "browserbase", pointer });
  await store.agents.create({ id: "kept-agent", name: "kept-agent" }, { id: "rev-kept-agent", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id, agentId: "kept-agent", revisionId: "rev-kept-agent" }, { body: { input: { message: "Go." }, title: "Handed", place: { mode: "runner" }, plane: { browser: "browserbase" } } });
  await save(WORD);
  const claim = await store.claim(id, "runner-a", { leaseMs: 600_000 });
  await store.runs.update(claim, { signInHanded: [pointerHash(WORD)] });
  await end(store, id, { claim, pairs: 30, answer: `It signed in with ${WORD}.` });
  const all = await pages(api, id, "&limit=20");
  assert.ok(!all.join("").includes(WORD), "the pointer is cut");
  const last = pathOf(id, JSON.parse(all.at(-2)).next_after, "&limit=20");
  assert.equal((await workOf(store, () => text(api, last))).journals, 0, "made ahead");
  await save("another-one-of-its-own");
  const next = await text(api, last);
  assert.ok(!next.includes(WORD));
  assert.equal(next, await asBuilt(() => text(api, last)));
});

test("a purge after the first page: the next answers 410, and nothing of the run is held", async (t) => {
  servers.clear();
  const { api, store } = await served(t, { runner: false, listerIdleMs: Infinity });
  const id = await seedRun(store, "run-ahead", { pairs: 30 });
  const { next_after } = JSON.parse(await text(api, pathOf(id, 0, "&limit=20")));
  assert.ok(heldBytes() > 0);
  assert.equal((await api("DELETE", `/runs/${id}`)).status, 204);
  const answer = await api("GET", pathOf(id, next_after, "&limit=20"));
  assert.deepEqual([answer.status, answer.body.error?.code], [410, "purged"]);
  assert.equal(heldBytes(), 0);
});

test("a page made ahead for one workspace is a missing run to another", async (t) => {
  const scoped = randomBytes(24).toString("hex");
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token: scoped }], workspaceTokens: ["v2"] });
  const send = async (workspace, method, path, body) => {
    const res = await fetch(`${server.url}/v2${path}`, { method, headers: { authorization: `Bearer ${scoped}`, "agentrun-workspace": workspace, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
  };
  const made = await send("org:one", "POST", "/agents", { definition: { version: 1, name: "One", instructions: "Answer.", skills: [], tools: [] } });
  const run = await send("org:one", "POST", `/agents/${made.body.agent_id}/runs`, { input: { content: "Hello." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = await end(server.store, run.body.run_id, { pairs: 30 });
  const first = await send("org:one", "GET", pathOf(id, 0, "&limit=20"));
  assert.equal(first.body.has_more, true);
  const next = pathOf(id, first.body.next_after, "&limit=20");
  const other = await send("org:two", "GET", next);
  assert.deepEqual([other.status, other.body.error?.code], [404, "not_found"]);
  assert.equal((await send("org:one", "GET", next)).status, 200);
});

test("an ended run a message waits on is not final: nothing of it is kept or made ahead", async (t) => {
  servers.clear();
  const { api, store } = await served(t, { runner: false, listerIdleMs: Infinity });
  const id = await seedRun(store, "run-waiting", { pairs: 30 });
  const settled = JSON.parse(await text(api, pathOf(id, 0, "&limit=20")));
  assert.deepEqual([settled.final, settled.has_more], [true, true]);
  assert.ok(heldBytes() > 0, "once settled, its pages are kept");
  const sent = await api("POST", `/runs/${id}/messages`, { content: "Go on." });
  assert.ok(sent.status < 300, JSON.stringify(sent.body));
  const waiting = JSON.parse(await text(api, pathOf(id, settled.next_after, "&limit=20")));
  assert.equal(waiting.final, false);
  forget(id);
  await text(api, pathOf(id, 0, "&limit=20"));
  assert.equal(heldBytes(), 0);
});

test("a run still at work has no pages made ahead: each is read as it stands", async (t) => {
  servers.clear();
  const { api, store } = await served(t, { runner: false, listerIdleMs: Infinity });
  await seedRun(store, "run-live", { pairs: 30, live: true });
  const { next_after, final, has_more } = JSON.parse(await text(api, pathOf("run-live", 0, "&limit=20")));
  assert.deepEqual([final, has_more], [false, true]);
  assert.equal(heldBytes(), 0);
  assert.ok((await workOf(store, () => text(api, pathOf("run-live", next_after, "&limit=20")))).journals > 0);
});

test("another limit or calls=whole takes none of the pages made for the first", async (t) => {
  const { api, store } = await served(t, { runner: false, listerIdleMs: Infinity });
  const id = await seedRun(store, "run-ahead", { pairs: 30 });
  const { next_after } = JSON.parse(await text(api, pathOf(id, 0, "&limit=20")));
  const same = JSON.parse(await text(api, pathOf(id, next_after, "&limit=20")));
  assert.equal(same.rows.length, 20);
  assert.equal(JSON.parse(await text(api, pathOf(id, next_after, "&limit=7"))).rows.length, 7);
  const whole = JSON.parse(await text(api, pathOf(id, 0, "&limit=20&calls=whole")));
  assert.ok(whole.rows.some((one) => one.tool_input !== undefined) && !same.rows.some((one) => one.tool_input !== undefined), "a call's whole input in the one shape alone");
});

test("pages cut at once are page() asked one after the other, with a row dropped between and a cursor of another log", () => {
  const log = new RowLog(new ChangeClock());
  const rows = Array.from({ length: 23 }, (_, n) => ({ id: `r${n}`, kind: "text", text: `row ${n}` }));
  log.sync(rows);
  const early = log.page(0, 5).next_after;
  log.sync(rows.filter((_, n) => n !== 7 && n !== 21).map((one) => (one.id === "r3" ? { ...one, text: "changed" } : one)));
  log.setState("completed:idle");
  for (const start of [0, early, log.last, log.last + 100]) for (const limit of [1, 5, 21, 50]) {
    const one = [];
    for (let after = start, has = true; has; ) {
      const page = log.page(after, limit);
      one.push(page);
      ({ next_after: after, has_more: has } = page);
    }
    assert.deepEqual(log.pages(start, limit, 100), one, `after ${start}, limit ${limit}`);
    assert.deepEqual(log.pages(start, limit, 2), one.slice(0, 2));
  }
});

/** Kept answers over a store of runs `ids`, within `bytes`; `read` answers whether it built, `lines` what was logged. */
async function bounded(t, ids, bytes) {
  const { store } = await storeOn(t);
  for (const id of ids) await seedRun(store, id, { pairs: 0 });
  const was = keptBudget.bytes;
  keptBudget.bytes = bytes;
  t.after(() => (keptBudget.bytes = was));
  const lines = [];
  const kept = new KeptAnswers({ store, serverSecrets: () => [] }, (sources) => sources, (line) => lines.push(line));
  const read = async (id, key, size, { during = async () => {}, ahead = [], final = true } = {}) => {
    let built = false;
    await kept.read(id, key, async (from) => {
      built = true;
      await during(from);
      return { body: "x".repeat(size), final, ahead: ahead.map(([of, long]) => ({ key: of, body: "y".repeat(long) })) };
    });
    return built;
  };
  return { store, kept, read, lines };
}

test("pages made ahead take only the room that is free: no other run's answer goes for them, nor the run's own", async (t) => {
  const { kept, read } = await bounded(t, ["run-0", "run-1"], 400_000);
  await read("run-1", "view", 60_000);
  await read("run-0", "own", 30_000);
  const ahead = Array.from({ length: 10 }, (_, n) => [`page ${n + 1}`, 20_000]);
  await read("run-0", "page 0", 20_000, { ahead });
  assert.ok(kept.bytes <= 60_000 + 100_000 + 2_000, `${kept.bytes} bytes`);
  for (const [id, key] of [["run-1", "view"], ["run-0", "own"], ["run-0", "page 0"], ["run-0", "page 1"]]) assert.equal(await read(id, key, 1), false, `${id} ${key} is kept`);
  assert.equal(await read("run-0", "page 9", 20_000), true, "past the run's share: made when it is asked for");
});

test("nothing is made ahead of an answer that is not kept, nor once its run is forgotten", async (t) => {
  const { store, kept, read } = await bounded(t, ["run-0"], 400_000);
  const ahead = [["next", 10]];
  await read("run-0", "live", 10, { ahead, final: false });
  await read("run-0", "wrote", 10, { ahead, during: (from) => from.store.settings.put("kept.test", 1) });
  await read("run-0", "purged", 10, { ahead, during: async () => void forgetServed(store, "run-0") });
  await read("run-0", "huge", 150_000, { ahead });
  assert.equal(kept.bytes, 0);
  // Forgotten while the pages after it are made.
  const reading = read("run-0", "first", 10, { ahead: Array.from({ length: 50 }, (_, n) => [`next ${n}`, 10]) });
  while (kept.bytes === 0) await new Promise((resolve) => setImmediate(resolve));
  forgetServed(store, "run-0");
  await reading;
  assert.equal(kept.bytes, 0);
});

test("one line says why an answer was not kept: a fixed word and numbers, once a run, a word and a minute", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 3) });
  const { store, read, lines } = await bounded(t, ["run-0", "run-1"], 400_000);
  await store.settings.put("kept.big", "z".repeat(1_200_000));
  await store.settings.put("kept.test", 1);
  const said = async (word, key, size, more) => {
    for (let n = 0; n < 2; n++) await read("run-0", key, size, more);
    const line = lines.splice(0);
    assert.equal(line.length, 1, `${word}: ${line.join("\n")}`);
    assert.match(line[0], new RegExp(`^at=\\S+ event=answer_not_kept run=run-0 answer=timeline why=${word} reads=\\d+( read_bytes=\\d+)? body_bytes=\\d+$`));
    return line[0];
  };
  const setting = (key) => (from) => from.store.settings.get(key);
  await said("not_final", "timeline 1", 10, { final: false });
  await said("unlisted", "timeline 2", 10, { during: (from) => from.store.mcp.servers() });
  await said("purged", "timeline 3", 10, { during: async () => void forgetServed(store, "run-0") });
  await said("too_large", "timeline 4", 150_000);
  assert.ok(Number(/read_bytes=(\d+)/.exec(await said("read_bytes", "timeline 5", 10, { during: setting("kept.big") }))[1]) > 1_200_000);
  assert.match(await said("reads", "timeline 6", 10, { during: async (from) => { for (let n = 0; n < 80; n++) await from.store.settings.get(`kept.${n}`); } }), /reads=8\d /);
  let turn = 1;
  await said("moved", "timeline 7", 10, { during: async (from) => { await from.store.settings.get("kept.test"); await store.settings.put("kept.test", ++turn); await from.store.settings.get("kept.test"); } });
  await read("run-0", "timeline 8", 10, { during: setting("kept.test") });
  assert.deepEqual(lines.splice(0), []);
  await store.settings.put("kept.test", ++turn);
  await read("run-0", "timeline 8", 10, { during: setting("kept.test") });
  assert.match(lines.splice(0).join("\n"), /^at=\S+ event=answer_not_kept run=run-0 answer=timeline why=changed reads=\d+ body_bytes=12$/);
  await read("run-1", "timeline 1", 10, { final: false });
  assert.equal(lines.splice(0).length, 1, "another run's");
  t.mock.timers.tick(60_000);
  await read("run-0", "timeline 1", 10, { final: false });
  assert.equal(lines.splice(0).length, 1, "the next minute");
});

test("runs dropped for room are said in one line a minute, their number and bytes alone", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 3) });
  const ids = Array.from({ length: 8 }, (_, n) => `run-${n}`);
  const { read, lines } = await bounded(t, ids, 400_000);
  for (const id of ids) await read(id, "view", 90_000);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /^at=\S+ event=answers_dropped runs=1 bytes=9\d{4}$/);
});
