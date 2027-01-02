// The answers of ended runs are built a few at a time (ended-builds.ts): 3 on the server, 2 of one workspace. These pin who
// waits, who never does, what is shared, and that a place always comes back.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { end, seedRun } from "./read-work.mjs";
import { storeOn } from "./store-helpers.mjs";
import { call, cookieOf, serve, withEnv } from "./support.mjs";

const { EndedBuilds, endedBuilds } = await import("../dist/ended-builds.js");
const { ApiError } = await import("../dist/errors.js");
const { inWorkspace, outOfScope, workspaceNow } = await import("../dist/workspace-scope.js");
const { KeptAnswers } = await import("../dist/kept-answers.js");
const { streamOpens } = await import("../dist/routes/run-timeline.js");
const { forgetServed } = await import("../dist/store-view.js");

/** The last lookup of a run's row or workspace (held): they end in the order they were asked, so the reads come in theirs. */
let lookups = Promise.resolve();
const settled = async () => {
  for (let last; last !== lookups; ) await (last = lookups);
  for (let n = 0; n < 20; n++) await sleep(1);
};
const until = async (what, holds) => {
  for (let n = 0; !holds(); n++) {
    assert.ok(n < 2_000, `never: ${what}`);
    await sleep(5);
  }
};
const refusedOf = (promise) => promise.then(() => assert.fail("answered"), (error) => error);
function bounds(t, given) {
  const was = { ...endedBuilds };
  Object.assign(endedBuilds, given);
  t.after(() => Object.assign(endedBuilds, was));
}

/** Kept answers over a store with ended runs `a-1`… of workspace `a` and so on; each build held until it is let go. */
async function held(t, ids) {
  const { store } = await storeOn(t);
  for (const id of ids) {
    const workspace = id.split("-")[0];
    if (!(await store.agents.get(workspace))) await store.agents.create({ id: workspace, name: workspace, workspace }, { id: `rev-${workspace}`, kind: "agentic", body: { instructions: "Answer." } });
    await store.runs.create({ id, agentId: workspace, revisionId: `rev-${workspace}`, workspace }, { body: { input: { message: "Go." }, title: "Ended", place: { mode: "runner" } } });
    await end(store, id, { pairs: 0 });
    assert.equal(await store.runs.workspace(id), workspace);
  }
  for (const name of ["get", "workspace"]) {
    const lookup = store.runs[name].bind(store.runs);
    store.runs[name] = (...args) => {
      const found = lookups.then(() => lookup(...args));
      lookups = found.catch(() => {});
      return found;
    };
  }
  const lines = [];
  const kept = new KeptAnswers({ store, serverSecrets: () => [] }, (sources) => sources, (line) => lines.push(line));
  const builds = [];
  const read = (id, { final = true, key = "run", ...asker } = {}) => {
    const answer = kept.read(id, key, async (from) => {
      const gate = Promise.withResolvers();
      // One that fails may do so before the build waits for it.
      gate.promise.catch(() => {});
      const mark = await from.store.settings.get("test.mark");
      builds.push({ id, key, go: gate.resolve, fail: gate.reject });
      await gate.promise;
      return { body: { id, key, mark, build: builds.length }, final };
    }, asker).then((bytes) => JSON.parse(bytes.toString()));
    answer.catch(() => {});
    return answer;
  };
  return { store, kept, lines, builds, read, begun: () => builds.map(({ id }) => id) };
}

test("one workspace's many reads take two places: another's read begins at once, and the longest wait goes first", async (t) => {
  const { builds, read, begun } = await held(t, ["a-1", "a-2", "a-3", "a-4", "b-1", "b-2", "c-1"]);
  const all = ["a-1", "a-2", "a-3", "a-4"].map((id) => read(id));
  await until("two of a", () => builds.length === 2);
  await settled();
  assert.deepEqual(begun().sort(), ["a-1", "a-2"]);
  all.push(read("b-1"));
  await until("b's first", () => builds.length === 3);
  all.push(read("b-2"));
  await settled();
  all.push(read("c-1"));
  await settled();
  assert.deepEqual(begun().sort(), ["a-1", "a-2", "b-1"], "three at once");
  builds[2].go();
  await until("the next", () => builds.length === 4);
  assert.equal(begun()[3], "b-2", "a has its two: the one that waited longest of the others");
  builds[0].go();
  await until("the next", () => builds.length === 5);
  assert.equal(begun()[4], "a-3");
  for (let n = 0; n < 7; n++) {
    await until(`build ${n}`, () => builds.length > n);
    builds[n].go();
  }
  assert.deepEqual((await Promise.all(all)).map(({ id }) => id), ["a-1", "a-2", "a-3", "a-4", "b-1", "b-2", "c-1"]);
});

test("a kept answer, and a run that ended just now, wait for no place", async (t) => {
  const { store, builds, read } = await held(t, ["a-1", "a-2", "b-1", "c-1", "c-2"]);
  const first = read("c-1");
  await until("its build", () => builds.length === 1);
  builds[0].go();
  const made = await first;
  for (const id of ["a-1", "a-2", "b-1"]) read(id);
  await until("all places", () => builds.length === 4);
  assert.deepEqual(await read("c-1"), made);
  const waits = read("c-2");
  await settled();
  assert.equal(builds.length, 4);
  await store.runs.create({ id: "c-new", agentId: "c", revisionId: "rev-c", workspace: "c" }, { body: { input: { message: "Go." }, title: "New", place: { mode: "runner" } } });
  const claim = await store.claim("c-new", "runner-a", { leaseMs: 600_000 });
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done.", costUsd: 0, endedAt: Date.now() - 60_000 });
  const now = read("c-new");
  await until("the new one's", () => builds.length === 5);
  assert.equal(builds[4].id, "c-new");
  for (const build of builds) build.go();
  await now;
  await until("the last", () => builds.length === 6);
  builds[5].go();
  await waits;
});

test("requests for one answer share its build; one that comes while it is under way never takes what was read before it asked", async (t) => {
  const { store, builds, read } = await held(t, ["a-1", "a-2", "a-3"]);
  // Kept: the later ones take the kept answer.
  const first = read("a-1");
  await until("its build", () => builds.length === 1);
  const later = [read("a-1"), read("a-1")];
  await settled();
  builds[0].go();
  assert.deepEqual(await Promise.all(later), [await first, await first]);
  assert.equal(builds.length, 1);
  // Never kept: the later ones share one more, begun after them.
  await store.settings.put("test.mark", "old");
  const before = read("a-2", { final: false });
  await until("its build", () => builds.length === 2);
  await store.settings.put("test.mark", "new");
  const after = [read("a-2", { final: false }), read("a-2", { final: false }), read("a-2", { final: false })];
  await settled();
  builds[1].go();
  await until("one more", () => builds.length === 3);
  await settled();
  builds[2].go();
  assert.equal((await before).mark, "old");
  for (const one of await Promise.all(after)) assert.deepEqual([one.mark, one.build], ["new", 3]);
  assert.equal(builds.length, 3);
});

test("a wait past its bound is refused 503 with when to ask again, says so in the log, and leaves the line", async (t) => {
  bounds(t, { waitMs: 60 });
  const { builds, read, lines } = await held(t, ["a-1", "a-2", "a-3"]);
  const two = [read("a-1"), read("a-2")];
  await until("two", () => builds.length === 2);
  const refused = await refusedOf(read("a-3"));
  assert.equal(refused.status, 503);
  assert.equal(refused.headers["retry-after"], "5");
  const { error } = refused.body("request");
  assert.deepEqual([error.code, error.retryable, error.retry_after_ms, error.details], ["unavailable", true, 5_000, { reason: "reads_full" }]);
  const line = lines.find((one) => one.includes("event=ended_build_refused"));
  assert.match(line, / waited_ms=\d+ in_line=1 places_taken=2 level=warn$/);
  for (const build of builds) build.go();
  await Promise.all(two);
  await settled();
  assert.equal(builds.length, 2, "nothing is built for one that was refused");
});

test("one that asks not to wait is refused at once when no place is free, and answered as any other when one is, or from what is kept", async (t) => {
  const { builds, read, begun, lines } = await held(t, ["a-1", "a-2", "a-3", "a-4"]);
  const said = () => lines.filter((one) => one.includes("event=ended_build_refused")).length;
  const first = read("a-1", { now: true });
  await until("a free place", () => builds.length === 1);
  builds[0].go();
  const made = await first;
  const two = [read("a-2"), read("a-3")];
  await until("two", () => builds.length === 3);
  assert.deepEqual((await refusedOf(read("a-4", { now: true }))).extra.details, { reason: "reads_full" });
  assert.equal(said(), 1, "said in the log");
  assert.deepEqual(await read("a-1", { now: true }), made);
  const waits = read("a-4");
  await settled();
  assert.equal((await refusedOf(read("a-4", { now: true }))).status, 503, "one in the line already is no place either");
  for (const build of builds) build.go();
  await until("the one that waits", () => builds.length === 4);
  builds[3].go();
  assert.equal((await waits).id, "a-4");
  await Promise.all(two);
  assert.deepEqual(begun().sort(), ["a-1", "a-2", "a-3", "a-4"]);
});

test("one that asks not to wait is refused at once while its answer is being built, and the next ask gets what was built", async (t) => {
  const { builds, read } = await held(t, ["a-1"]);
  const first = read("a-1");
  await until("its build", () => builds.length === 1);
  const waits = read("a-1");
  const refused = await Promise.race([refusedOf(read("a-1", { now: true })), sleep(5_000, "late", { ref: false })]);
  assert.deepEqual([refused.status, refused.extra?.details], [503, { reason: "reads_full" }]);
  builds[0].go();
  const made = await first;
  assert.deepEqual(await waits, made, "one that waits gets it");
  assert.deepEqual(await read("a-1", { now: true }), made);
  assert.equal(builds.length, 1);
});

test("at most eight requests of one workspace wait, shared ones counted; another workspace's first begins", async (t) => {
  const { builds, read } = await held(t, ["a-1", "a-2", "a-3", "a-4", "b-1"]);
  const all = [read("a-1"), read("a-2")];
  await until("two", () => builds.length === 2);
  for (const id of ["a-1", "a-3", "a-3", "a-3", "a-4", "a-4", "a-4", "a-4"]) all.push(read(id));
  await settled();
  for (const id of ["a-1", "a-3"]) assert.deepEqual((await refusedOf(read(id))).extra.details, { reason: "reads_full" });
  all.push(read("b-1"));
  await until("b's", () => builds.length === 3);
  for (let n = 0; n < 5; n++) {
    await until(`build ${n}`, () => builds.length > n);
    builds[n].go();
  }
  await Promise.all(all);
  assert.equal(builds.length, 5, "one build for each answer");
});

test("a client that goes leaves the line; another waiting for the same build keeps it; a build begun is kept all the same", async (t) => {
  const { builds, read, begun } = await held(t, ["a-1", "a-2", "a-3", "a-4"]);
  const gone = { one: new AbortController(), shared: new AbortController(), under: new AbortController() };
  const under = read("a-1", { signal: gone.under.signal });
  const second = read("a-2");
  await until("two", () => builds.length === 2);
  const left = read("a-3", { signal: gone.one.signal });
  const leaves = read("a-4", { signal: gone.shared.signal });
  await settled();
  const stays = read("a-4");
  await settled();
  for (const one of Object.values(gone)) one.abort();
  for (const one of [under, left, leaves]) assert.equal((await refusedOf(one)).code, "unavailable");
  await settled();
  assert.deepEqual(begun().sort(), ["a-1", "a-2"], "the build begun holds its place");
  builds[0].go();
  await until("the shared one", () => builds.length === 3);
  assert.equal(builds[2].id, "a-4");
  builds[1].go();
  builds[2].go();
  assert.equal((await stays).id, "a-4");
  await second;
  assert.equal((await read("a-1")).id, "a-1");
  assert.equal(builds.length, 3, "kept though its client had gone");
});

test("a build that fails gives its place back, and the next is made", async (t) => {
  const { builds, read } = await held(t, ["a-1", "a-2", "a-3"]);
  const fails = [read("a-1"), read("a-2")];
  const next = read("a-3");
  await until("two", () => builds.length === 2);
  for (const build of builds) build.fail(new Error("no journal"));
  for (const one of fails) assert.equal((await refusedOf(one)).message, "no journal");
  await until("the next", () => builds.length === 3);
  builds[2].go();
  await next;
  const again = read("a-1");
  await until("again", () => builds.length === 4);
  builds[3].go();
  assert.equal((await again).id, "a-1");
});

test("a build that does not end gives its place back after a while, and holds up no later request for the same answer", async (t) => {
  bounds(t, { holdMs: 150 });
  const { builds, read, lines, begun } = await held(t, ["a-1", "a-2", "a-3", "b-1", "c-1"]);
  const slow = [read("a-1"), read("a-2")];
  await until("two", () => builds.length === 2);
  const same = read("a-1");
  const next = read("a-3");
  await until("both after the hold", () => builds.length === 4);
  assert.deepEqual(begun().slice(2).sort(), ["a-1", "a-3"]);
  assert.match(lines.find((one) => one.includes("event=ended_build_slow")), / held_ms=150 in_line=\d+ places_taken=2 level=warn$/);
  builds[2].go();
  builds[3].go();
  assert.deepEqual([(await same).id, (await next).id], ["a-1", "a-3"]);
  builds[0].go();
  builds[1].go();
  assert.deepEqual((await Promise.all(slow)).map(({ id }) => id), ["a-1", "a-2"], "those who took it get it all the same");
  // Their late end gives back no place a second time.
  endedBuilds.holdMs = 60_000;
  const four = ["a-1", "a-2", "b-1", "c-1"].map((id) => read(id, { key: "usage" }));
  await until("three of four", () => builds.length === 7);
  await settled();
  assert.deepEqual(begun().slice(4).sort(), ["a-1", "a-2", "b-1"]);
  builds[4].go();
  await until("the fourth", () => builds.length === 8);
  for (const { go } of builds.slice(5)) go();
  await Promise.all(four);
});

test("one that waits for another's build of its answer to end is refused past the bound; the build goes on and is kept", async (t) => {
  bounds(t, { waitMs: 100, waiting: 1 });
  const { builds, read, lines } = await held(t, ["a-1"]);
  const first = read("a-1");
  await until("its build", () => builds.length === 1);
  for (const time of ["first", "second"]) {
    const refused = await Promise.race([refusedOf(read("a-1")), sleep(5_000, "late", { ref: false })]);
    assert.deepEqual([refused.status, refused.extra?.details], [503, { reason: "reads_full" }], `the ${time}: one that was refused waits no more`);
    assert.match(lines.at(-1), /event=ended_build_refused waited_ms=\d{2,} /);
  }
  builds[0].go();
  const made = await first;
  assert.deepEqual(await read("a-1"), made);
  assert.equal(builds.length, 1);
});

test("the wait for another's build and the wait for a place share one bound; where a place is free the build begins, however long it waited", async (t) => {
  bounds(t, { places: 1, waitMs: 2_000 });
  const { builds, read, lines } = await held(t, ["a-1", "b-1"]);
  const first = read("a-1", { final: false });
  await until("its build", () => builds.length === 1);
  const asked = performance.now();
  const late = read("a-1", { final: false });
  await settled();
  const other = read("b-1", { final: false });
  await sleep(1_200);
  // The place goes to b's, which waited in the line; nothing of a's was kept.
  builds[0].go();
  await first;
  await until("b's", () => builds.length === 2);
  assert.equal((await refusedOf(late)).status, 503);
  const waited = performance.now() - asked;
  assert.ok(waited >= 1_990 && waited < 3_000, `refused after ${waited} ms in all`);
  assert.ok(Number(/event=ended_build_refused waited_ms=(\d+) /.exec(lines.at(-1))[1]) >= 1_990, lines.at(-1));
  const joins = read("b-1", { final: false });
  await sleep(1_200);
  // Its bound is passed by the time the place is free, and there is no wait left to refuse.
  const at = performance.now.bind(performance);
  t.mock.method(performance, "now", () => at() + 2_000);
  builds[1].go();
  await other;
  await until("its own", () => builds.length === 3);
  builds[2].go();
  assert.equal((await joins).id, "b-1");
});

test("a build of its own (placed) takes a place", async (t) => {
  const { kept, builds, read } = await held(t, ["a-1", "a-2", "a-3"]);
  const two = [read("a-1"), read("a-2")];
  await until("two", () => builds.length === 2);
  let made = false;
  const placed = kept.placed("a-3", async () => (made = true));
  await settled();
  assert.equal(made, false);
  builds[0].go();
  assert.equal(await placed, true);
  builds[1].go();
  await Promise.all(two);
});

test("one that may no longer read the run once it has waited gets its refusal, not the answer", async (t) => {
  const { builds, read } = await held(t, ["a-1", "a-2", "a-3"]);
  const two = [read("a-1"), read("a-2")];
  let may = true;
  const allowed = async () => { if (!may) throw new Error("no run"); };
  const waits = read("a-3", { allowed });
  const sees = read("a-3");
  await until("two", () => builds.length === 2);
  may = false;
  for (const build of builds) build.go();
  await until("the third", () => builds.length === 3);
  builds[2].go();
  assert.equal((await refusedOf(waits)).message, "no run");
  assert.equal((await sees).id, "a-3");
  await Promise.all(two);
});

/** A server whose ended-run builds are each held until `go`. */
async function server(t, options = {}) {
  const gate = Promise.withResolvers();
  const state = { begun: [], hold: true };
  const { read } = KeptAnswers.prototype;
  KeptAnswers.prototype.read = function (runId, key, build, asker) {
    return read.call(this, runId, key, async (from) => {
      state.begun.push(`${runId} ${key.split(" ")[0]}`);
      if (state.hold) await gate.promise;
      return build(from);
    }, asker);
  };
  t.after(() => {
    KeptAnswers.prototype.read = read;
    gate.resolve();
  });
  const made = await serve(t, { runner: false, ...options });
  return { ...made, state, go: () => { state.hold = false; gate.resolve(); } };
}

/** A server (server) with API tokens of workspaces `a` and `b` and one with none, an ended run of each (`a-1`, `b-1`,
 *  `b-2`), one place of ended builds, and `lined(count)`: once `count` more requests wait or build in the line. */
async function workspaces(t) {
  const scoped = `not-a-secret-scoped-${"0".repeat(24)}`;
  const host = `not-a-secret-host-${"0".repeat(24)}`;
  const made = await server(t, { apiOnly: true, tokens: [{ id: "v2", token: scoped }, { id: "ops", token: host }], workspaceTokens: ["v2"] });
  const { store } = made;
  for (const id of ["a-1", "a-2", "b-1", "b-2"]) {
    const workspace = id.split("-")[0];
    if (!(await store.agents.get(workspace))) await store.agents.create({ id: workspace, name: workspace, workspace }, { id: `rev-${workspace}`, kind: "agentic", body: { instructions: "Answer." } });
    await store.runs.create({ id, agentId: workspace, revisionId: `rev-${workspace}`, workspace }, { body: { input: { message: "Go." }, title: "Ended", place: { mode: "runner" } } });
    await end(store, id);
  }
  const ask = (token, headers) => (path) => call(made.port, { method: "GET", path: `/v2${path}`, headers: { authorization: `Bearer ${token}`, ...headers } });
  const { join } = EndedBuilds.prototype;
  let joins = 0;
  EndedBuilds.prototype.join = function (...args) {
    const joined = join.apply(this, args);
    joins++;
    return joined;
  };
  t.after(() => (EndedBuilds.prototype.join = join));
  const lined = async (count, send) => {
    const before = joins;
    const sent = send();
    await until("in the line", () => joins === before + count);
    return { sent };
  };
  bounds(t, { places: 1, perWorkspace: 1 });
  return { ...made, lined, a: ask(scoped, { "agentrun-workspace": "a" }), b: ask(scoped, { "agentrun-workspace": "b" }), none: ask(host) };
}

test("a workspace's reads of its own ended run that waited behind another workspace's are answered", { timeout: 60_000 }, async (t) => {
  const { a, b, state, go, lined } = await workspaces(t);
  const first = b("/runs/b-1/usage");
  await until("b's build", () => state.begun.length === 1);
  const { sent } = await lined(2, () => ["usage", "trace"].map((read) => a(`/runs/a-1/${read}`)));
  go();
  assert.equal((await first).status, 200);
  for (const answer of await Promise.all(sent)) assert.equal(answer.status, 200, answer.text.slice(0, 300));
});

test("two askers of one answer, one with a workspace and one without, get the same bytes", { timeout: 60_000 }, async (t) => {
  const { a, b, none, state, go, lined } = await workspaces(t);
  const first = b("/runs/b-1/usage");
  await until("b's build", () => state.begun.length === 1);
  // The workspace's request is the first of one answer's askers, and the other of the other's.
  const usage = [(await lined(1, () => a("/runs/a-1/usage"))).sent, (await lined(1, () => none("/runs/a-1/usage"))).sent];
  const trace = [(await lined(1, () => none("/runs/a-2/trace"))).sent, (await lined(1, () => a("/runs/a-2/trace"))).sent];
  go();
  await first;
  for (const pair of [usage, trace]) {
    const [one, other] = await Promise.all(pair);
    assert.deepEqual([one.status, other.status], [200, 200], one.text);
    assert.equal(one.text, other.text);
  }
  assert.deepEqual(state.begun.filter((build) => build.startsWith("a-")).sort(), ["a-1 usage", "a-2 trace"], "one build each");
});

test("a build that waited in line runs in the async context of the request that asked for it, not of the one whose end began it", async (t) => {
  bounds(t, { places: 1, perWorkspace: 1 });
  const builds = new EndedBuilds();
  const request = new AsyncLocalStorage();
  const gate = Promise.withResolvers();
  const join = (name, build) => {
    const asked = () => builds.join(`answer of ${name}`, builds.ask(), "w", build);
    return name === undefined ? asked() : request.run(name, asked);
  };
  const first = join("first", () => gate.promise);
  const others = ["one", undefined, "three"].map((name) => join(name, async () => {
    const before = request.getStore();
    await sleep(1);
    return [before, request.getStore()];
  }));
  gate.resolve();
  await first;
  assert.deepEqual((await Promise.all(others)).map(({ made }) => made), [["one", "one"], [undefined, undefined], ["three", "three"]]);
});

test("two requests of two workspaces that share one build are each checked after the wait, in their own context", async (t) => {
  const { store, builds, read } = await held(t, ["a-1", "a-2", "c-1"]);
  bounds(t, { places: 1, perWorkspace: 1 });
  for (const [run, order] of [["a-1", ["a", "b"]], ["a-2", ["b", "a"]]]) {
    const checked = [];
    const allowed = async () => {
      checked.push(workspaceNow());
      if (outOfScope(await store.runs.workspace(run))) throw new ApiError("not_found", `no run ${run}`);
    };
    const before = builds.length;
    const holding = read("c-1", { key: `holds for ${run}` });
    await until("the place is held", () => builds.length === before + 1);
    const askers = order.map((workspace) => inWorkspace(workspace, () => read(run, { allowed })));
    const answers = Object.fromEntries(order.map((workspace, at) => [workspace, askers[at]]));
    const refused = refusedOf(answers.b);
    await settled();
    assert.equal(builds.length, before + 1, "both wait");
    builds[before].go();
    await holding;
    await until("their build", () => builds.length === before + 2);
    builds[before + 1].go();
    assert.equal((await answers.a).id, run);
    assert.equal((await refused).code, "not_found");
    assert.equal(builds.length, before + 2, "one build for both");
    assert.deepEqual(checked.sort(), ["a", "b"]);
  }
});

test("two people of one workspace each open an old run: all eight reads are answered", { timeout: 60_000 }, async (t) => {
  const { api, store, state, go } = await server(t);
  const ids = [await seedRun(store, "run-1"), await seedRun(store, "run-2")];
  const reads = ids.flatMap((id) => ["", "/timeline", "/usage", "/trace"].map((read) => api("GET", `/runs/${id}${read}`)));
  await until("two", () => state.begun.length === 2);
  await settled();
  assert.equal(state.begun.length, 2, "two places, as of one workspace");
  const now = await api("GET", `/runs/${ids[0]}/usage`, undefined, { prefer: "respond-async, wait=0" });
  assert.deepEqual([now.status, now.body.error?.details], [503, { reason: "reads_full" }]);
  go();
  for (const answer of await Promise.all(reads)) assert.equal(answer.status, 200, JSON.stringify(answer.body).slice(0, 300));
});

test("a run purged, or moved out of reach, while its read waits is refused as to a new request", { timeout: 60_000 }, async (t) => {
  const { api, store, state, go } = await server(t);
  for (const id of ["run-1", "run-2", "run-3"]) await seedRun(store, id);
  const two = [api("GET", "/runs/run-1"), api("GET", "/runs/run-2")];
  await until("two", () => state.begun.length === 2);
  const waits = ["", "/timeline", "/usage"].map((read) => api("GET", `/runs/run-3${read}`));
  await settled();
  assert.equal((await api("DELETE", "/runs/run-3")).status, 204);
  go();
  await Promise.all(two);
  const [run, timeline, usage] = await Promise.all(waits);
  for (const answer of [run, timeline]) assert.deepEqual([answer.status, answer.body.error?.code], [410, "purged"]);
  const fresh = await api("GET", "/runs/run-3/usage");
  assert.deepEqual([usage.status, usage.body], [fresh.status, fresh.body]);
});

test("a key removed while its read waits opens nothing", { timeout: 60_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const { api, token, port, store, state, go } = await server(t, { accounts: true, openSetup: true });
  const origin = `http://127.0.0.1:${port}`;
  const set = await call(port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: "not-a-secret" } });
  const page = (method, path, body) => call(port, { method, path: `/v2${path}`, headers: { cookie: cookieOf(set), origin, "content-type": "application/json" }, body });
  const as = (bearer, path) => api("GET", path, undefined, { authorization: `Bearer ${bearer}` });
  for (const id of ["run-1", "run-2", "run-3"]) await seedRun(store, id);
  const made = await page("POST", "/settings/api-keys", { name: "Reader" });
  assert.equal(made.status, 201, made.text);
  const two = [as(token, "/runs/run-1"), as(token, "/runs/run-2")];
  await until("two", () => state.begun.length === 2);
  const waits = ["run-3", "run-3"].map((id, n) => as(n ? token : made.json.api_key, `/runs/${id}`));
  await settled();
  const removed = await page("DELETE", `/settings/api-keys/${made.json.id}`);
  assert.ok(removed.status < 300, removed.text);
  go();
  assert.deepEqual((await Promise.all([...two, ...waits])).map(({ status }) => status), [200, 200, 401, 200]);
});

test("a long poll of a run that ended and is not settled holds no place while it waits", { timeout: 60_000 }, async (t) => {
  const { runTimelineRoute } = await import("../dist/routes/run-timeline.js");
  const { store } = await storeOn(t);
  await seedRun(store, "run-1", { pairs: 0 });
  const lines = [];
  const kept = new KeptAnswers({ store, serverSecrets: () => [] }, (sources) => sources, (line) => lines.push(line));
  let final = false;
  const timeline = runTimelineRoute({
    store, servedTimelineDeps: {}, keptAnswers: kept, context: {}, pollMs: 10,
    runView: async () => ({ status: "completed", state: "ended", poll_after_ms: final ? 0 : 1_000 }),
    timelineRows: async () => [],
  });
  const answer = (query) => new Promise((resolve, reject) => {
    const res = { writeHead: () => res, end: (body) => resolve(JSON.parse(body.toString())), once: () => res };
    timeline({ headers: {} }, res, new URL(`http://local/?${query}`), "run-1", true, {}).catch(reject);
  });
  const { next_after } = await answer("after=0");
  bounds(t, { places: 1, perWorkspace: 1 });
  const polls = answer(`after=${next_after}&wait_ms=20000`);
  const short = answer(`after=${next_after}&wait_ms=300`);
  await sleep(50);
  assert.equal(await kept.placed("run-1", async () => "placed"), "placed");
  // While no place is free its looks change nothing; then it sees the run settled.
  const [has, free] = [Promise.withResolvers(), Promise.withResolvers()];
  const taken = kept.placed("run-1", () => {
    has.resolve();
    return free.promise;
  });
  await has.promise;
  final = true;
  assert.equal((await Promise.race([short, sleep(5_000, "late", { ref: false })])).final, false, "its wait over, it answers what it had");
  let answered = false;
  void polls.then(() => (answered = true));
  await sleep(100);
  assert.equal(answered, false);
  free.resolve();
  await taken;
  assert.equal((await polls).final, true);
  assert.deepEqual(lines.filter((one) => one.includes("event=ended_build_refused")), [], "its looks refuse nobody");
});

test("a long poll whose look meets a build of its page under way ends within its wait", { timeout: 60_000 }, async (t) => {
  const { runTimelineRoute } = await import("../dist/routes/run-timeline.js");
  const { store } = await storeOn(t);
  await seedRun(store, "run-1", { pairs: 0 });
  const kept = new KeptAnswers({ store, serverSecrets: () => [] }, (sources) => sources);
  const gate = Promise.withResolvers();
  let looks = 0;
  let other;
  const timeline = runTimelineRoute({
    store, servedTimelineDeps: {}, context: {}, pollMs: 10,
    keptAnswers: {
      read: async (runId, key, build, asker) => {
        if (asker.now && ++looks === 2) {
          // Another request's build of the same page begins right before this look, and goes on past the poll's wait.
          const begun = Promise.withResolvers();
          other = kept.read(runId, key, async () => {
            begun.resolve();
            await gate.promise;
            return { body: {}, final: false };
          });
          await begun.promise;
        }
        return kept.read(runId, key, build, asker);
      },
    },
    runView: async () => ({ status: "completed", state: "ended", poll_after_ms: 1_000 }),
    timelineRows: async () => [],
  });
  const answer = (query) => new Promise((resolve, reject) => {
    const res = { writeHead: () => res, end: (body) => resolve(JSON.parse(body.toString())), once: () => res };
    timeline({ headers: {} }, res, new URL(`http://local/?${query}`), "run-1", true, {}).catch(reject);
  });
  const { next_after } = await answer("after=0");
  const polls = answer(`after=${next_after}&wait_ms=1000`);
  assert.equal((await Promise.race([polls, sleep(5_000, "late", { ref: false })])).final, false, "it answers the page it has");
  assert.ok(looks > 2, "it looked while the build was under way");
  gate.resolve();
  await other;
});

/** The events of run `id`'s timeline stream, read until it ends or `enough` of them came. `last`: the id it goes on from. */
async function stream(url, token, id, enough = Infinity, { query = "", last } = {}) {
  const gone = new AbortController();
  const res = await fetch(`${url}/v2/runs/${id}/timeline${query}`, { headers: { accept: "text/event-stream", authorization: `Bearer ${token}`, ...(last ? { "last-event-id": last } : {}) }, signal: gone.signal });
  if (res.status !== 200) return { status: res.status, body: await res.json() };
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  const events = () => [...text.matchAll(/^event: (\w+)$/gm)].map(([, name]) => name);
  for (let part; events().length < enough && !(part = await reader.read()).done; ) text += part.value;
  gone.abort();
  return { status: 200, events: events(), text };
}

test("the event stream of an old run has its pages built in their places; a live run's takes none", { timeout: 60_000 }, async (t) => {
  const { api, url, token, store, state, go } = await server(t);
  for (const id of ["run-1", "run-2", "run-3"]) await seedRun(store, id);
  await store.runs.create({ id: "run-live", agentId: "kept-agent", revisionId: "rev-kept-agent" }, { body: { input: { message: "Go." }, title: "Live", place: { mode: "runner" } } });
  const two = [api("GET", "/runs/run-1/usage"), api("GET", "/runs/run-2/usage")];
  await until("two", () => state.begun.length === 2);
  const old = stream(url, token, "run-3");
  assert.deepEqual((await stream(url, token, "run-live", 1)).events, ["rows"]);
  await settled();
  assert.equal(state.begun.length, 2, "no build of the old one yet");
  go();
  const { events, text } = await old;
  assert.deepEqual(events, ["rows", "end"]);
  const { poll_after_ms: _, ...page } = (await api("GET", "/runs/run-3/timeline")).body;
  assert.deepEqual(JSON.parse(/^data: (.*)$/m.exec(text)[1]), page, "the page as its read answers it");
  await Promise.all(two);
  bounds(t, { places: 0, waitMs: 50 });
  await seedRun(store, "run-4");
  const refused = await stream(url, token, "run-4");
  assert.deepEqual([refused.status, refused.body.error.details], [503, { reason: "reads_full" }]);
});

const ASKED_BACK = /retry: 5000\nevent: end\ndata: \{"reason":"reconnect"\}\n\n$/;

test("a stream that opened before its first page, and gets no place for it, asks its client back", { timeout: 60_000 }, async (t) => {
  const { url, token, store } = await server(t);
  await seedRun(store, "run-1");
  const { ms } = streamOpens;
  t.after(() => { streamOpens.ms = ms; });
  streamOpens.ms = 20;
  bounds(t, { places: 0, waitMs: 300 });
  const { status, events, text } = await stream(url, token, "run-1");
  assert.deepEqual([status, events], [200, ["end"]]);
  assert.match(text, ASKED_BACK);
});

test("an open stream that waits for another's build of its page past the bound asks its client back", { timeout: 60_000 }, async (t) => {
  const { api, url, token, store, state, go } = await server(t);
  await seedRun(store, "run-1");
  const { ms } = streamOpens;
  t.after(() => { streamOpens.ms = ms; });
  streamOpens.ms = 20;
  bounds(t, { waitMs: 300 });
  const first = api("GET", "/runs/run-1/timeline");
  await until("its build", () => state.begun.length === 1);
  const { status, events, text } = await stream(url, token, "run-1");
  assert.deepEqual([status, events], [200, ["end"]]);
  assert.match(text, ASKED_BACK);
  go();
  assert.equal((await first).status, 200);
  assert.deepEqual((await stream(url, token, "run-1")).events, ["rows", "end"]);
});

test("a stream whose later page gets no place asks its client back, which goes on where it was", { timeout: 60_000 }, async (t) => {
  const { url, token, store, state, go } = await server(t);
  await seedRun(store, "run-1", { pairs: 90 });
  const first = stream(url, token, "run-1", Infinity, { query: "?limit=1" });
  await until("its first build", () => state.begun.length === 1);
  // The build under way makes the pages ahead too; the one after those finds no place.
  bounds(t, { places: 0, waitMs: 100 });
  go();
  const cut = await first;
  assert.match(cut.text, ASKED_BACK);
  assert.equal(cut.events.at(-2), "rows", "it had pages before");
  Object.assign(endedBuilds, { places: 3, waitMs: 15_000 });
  const last = [...cut.text.matchAll(/^id: (\d+)$/gm)].at(-1)[1];
  const rest = await stream(url, token, "run-1", Infinity, { query: "?limit=1", last });
  assert.match(rest.text, /data: \{"reason":"terminal"\}\n\n$/);
  const seqs = (text) => [...text.matchAll(/^data: (.*)$/gm)].flatMap(([, data]) => JSON.parse(data).rows ?? []).map(({ seq }) => seq);
  const whole = await stream(url, token, "run-1");
  assert.ok(seqs(whole.text).length > 65, "more rows than one build's pages");
  assert.deepEqual([...seqs(cut.text), ...seqs(rest.text)], seqs(whole.text));
});

test("an old run's graph, export and changes take a place too", { timeout: 60_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false });
  await seedRun(store, "run-1");
  const read = (name) => api("GET", `/runs/run-1/${name}`, undefined, { prefer: "wait=0" });
  const names = ["graph", "export", "changes"];
  const free = await Promise.all(names.map(async (name) => (await api("GET", `/runs/run-1/${name}`)).status));
  assert.deepEqual(free, [404, 200, 200], "an agentic run has no graph");
  bounds(t, { places: 0 });
  for (const name of names) {
    const { status, body } = await read(name);
    assert.deepEqual([status, body.error?.details], [503, { reason: "reads_full" }], name);
  }
});

// Advance only the monotonic clock, at the store boundary. The server can also read the
// same journal for a listing in the background, outside the build under test.
async function timedRead(t, { journal = 0, cost = 0, fail = false }) {
  const lines = [];
  const { api, store } = await serve(t, { runner: false, log: (line) => {
    if (line.includes("event=ended_build_")) lines.push(line);
  } });
  await seedRun(store, "run-1", { pairs: 51 });
  const building = new AsyncLocalStorage();
  const { read } = KeptAnswers.prototype;
  t.mock.method(KeptAnswers.prototype, "read", function (id, key, build, asker) {
    return read.call(this, id, key, (from) => building.run(true, () => build(from)), asker);
  });
  const { LIGHT_JOURNAL } = await import("../dist/store-reads/journal.js");
  const proto = Object.getPrototypeOf(store);
  const { readJournal } = proto;
  let now = 10_000;
  t.mock.method(performance, "now", () => now);
  t.mock.method(proto, "readJournal", function (id, options) {
    if (building.getStore()) {
      now += options === LIGHT_JOURNAL ? cost : journal;
      if (fail) throw new Error("journal unavailable");
    }
    return readJournal.call(this, id, options);
  });
  const answer = await api("GET", "/runs/run-1");
  assert.equal(answer.status, fail ? 500 : 200);
  if (fail) assert.equal(answer.body.error.code, "internal");
  else assert.equal(answer.body.result.final_answer, "Done.");
  return lines;
}

for (const slow of ["journal_ms", "cost_ms"]) {
  test(`an ended read between one and two seconds logs only its steps and charges the slow journal to ${slow}`, async (t) => {
    const lines = await timedRead(t, slow === "cost_ms" ? { cost: 1_500 } : { journal: 1_500 });
    assert.equal(lines.length, 1);
    const fields = Object.fromEntries(lines[0].split(" ").map((pair) => pair.split("=")));
    assert.match(fields.at, /^\S+Z$/);
    assert.deepEqual(fields, {
      at: fields.at, event: "ended_build_steps", took_ms: "1500", entries: "200",
      journal_ms: "0", rows_ms: "0", view_ms: "0", computer_ms: "0", cost_ms: "0", [slow]: "1500",
    });
  });
}

test("rounding two reads up separately would exceed the build time", async (t) => {
  const [line] = await timedRead(t, { journal: 500.6, cost: 500.6 });
  const fields = Object.fromEntries(line.split(" ").map((pair) => pair.split("=")));
  const sum = ["journal_ms", "rows_ms", "view_ms", "computer_ms", "cost_ms"].reduce((n, key) => n + Number(fields[key]), 0);
  assert.equal(fields.took_ms, "1001");
  assert.ok(sum <= Number(fields.took_ms));
});

test("an ended read under one second writes no build line", async (t) => {
  assert.deepEqual(await timedRead(t, { journal: 999 }), []);
});

test("an ended read whose journal fails logs only the steps begun, once across retries", async (t) => {
  const lines = await timedRead(t, { journal: 700, fail: true });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^at=\S+ event=ended_build_steps took_ms=1400 (?:view_ms=0 journal_ms=1400|journal_ms=1400 view_ms=0)$/);
});
