// GET /runs/rest (run-rest.ts): one call says for many runs whether they are at rest. Each field it tells is what the
// run's own read (GET /runs/{id}) says, and one it can't tell is named in `not_known`, never answered as null, false or no.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { agent, client, follow, serve, withEnv } from "./support.mjs";
import { until } from "./runner-support.mjs";

const { openStore } = await import("../dist/store/index.js");
const { runsRest } = await import("../dist/run-rest.js");
const { endedBuilds } = await import("../dist/ended-builds.js");
const { KeptAnswers } = await import("../dist/kept-answers.js");
const { timelineRenders } = await import("../dist/store-reads/journal.js");
const { mintSecret } = await import("../dist/standard-webhooks.js");
const { keptKeyOf } = await import("../dist/workspace/computer-kept.js");

const FAUX_REST = new URL("./fixtures/faux-run-rest.mjs", import.meta.url).pathname;
const FIELDS = ["status", "state", "team", "computer", "not_exportable", "folder_sync_failed"];
const ITEM_KEYS = ["run_id", "found", ...FIELDS, "not_known"].sort();
const HOST = `not-a-secret-host-${"0".repeat(24)}`;
const LOST = { words: "The run's final sync failed, so files written since the last one may be missing.", code: "failed", timed_out: false, deadline_ms: 1, provider: "e2b", computer: "box-1" };

/** `store`, each call put to `on` first by its name ("runs.launch", "readJournal", "journal.scanEntries"), a snapshot's
 *  calls too: a hook in `on` may throw, or answer a promise the call then waits for. */
function spy(store, on, path = "") {
  return new Proxy(store, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (name === "origin" || typeof name !== "string") return value;
      const at = path + name;
      if (typeof value === "function") {
        return (...args) => {
          if (at === "snapshot") {
            const [read, ...rest] = args;
            const run = () => value.call(target, (snapshot) => read(spy(snapshot, on)), ...rest);
            return on.snapshot ? on.snapshot(run) : run();
          }
          const call = () => {
            const answer = value.apply(target, args);
            return at === "readJournal" ? spy(answer, on, "journal.") : answer;
          };
          const wait = on[at]?.(...args);
          return wait ? wait.then(call) : call();
        };
      }
      return value !== null && typeof value === "object" ? spy(value, on, `${at}.`) : value;
    },
  });
}

/** A server on a store of its own, whose store's calls `server.on` hooks, and whose lists are built only when asked. */
async function served(t, options = {}) {
  if (!options.data) await serverStoreOnTarget();
  const on = {};
  const server = await serve(t, { listerIdleMs: Infinity, openStore: async (config) => spy(await openStore(config), on), ...options });
  server.on = on;
  return server;
}

/** One statement on the rows of `server`'s store, as no route writes them. */
async function onRows(server, sql, ...params) {
  const db = await raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(server.data, "store.sqlite"));
  await db.run(sql, ...params);
  await db.close();
}

const query = (ids) => ids.map((id) => `run=${encodeURIComponent(id)}`).join("&");

/** The items of GET /runs/rest for `ids`: one each, in the order asked, each found one with every field. */
async function restOf(api, ids, headers) {
  const res = await api("GET", `/runs/rest?${query(ids)}`, undefined, headers);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(Object.keys(res.body), ["runs"]);
  assert.deepEqual(res.body.runs.map((item) => item.run_id), ids);
  for (const item of res.body.runs) {
    assert.deepEqual(Object.keys(item).sort(), item.found === "yes" || item.found === "not_known" ? ITEM_KEYS : ["found", "run_id"], JSON.stringify(item));
    for (const field of item.not_known ?? []) assert.equal(item[field], null, `${field} is named and null`);
  }
  return res.body.runs;
}
const one = async (api, id) => (await restOf(api, [id]))[0];

/** The six fields as the run's own read says them. */
const saidBy = (read) => ({
  status: read.status,
  state: read.state,
  team: read.team ? { lead: read.team.lead ?? null, workers: read.team.workers ?? null } : null,
  computer: read.computer ? { kind: read.computer.kind, provider: read.computer.provider, state: read.computer.state, existing: read.computer.existing === true } : null,
  not_exportable: read.not_exportable ?? null,
  folder_sync_failed: read.folder_sync_failed !== undefined,
});

/** One table, one comparison: every field of each run in `table` (name: id) equals what its own read says, or is named in
 *  `not_known`, which is what `untold` names for it (none by default). The reads, by name. */
async function compare(api, table, untold = {}) {
  const names = Object.keys(table);
  const items = await restOf(api, names.map((name) => table[name]));
  const reads = {};
  for (const [at, name] of names.entries()) {
    const item = items[at];
    const { status, body } = await api("GET", `/runs/${table[name]}`);
    assert.equal(status, 200, JSON.stringify(body));
    reads[name] = body;
    assert.equal(item.found, "yes", name);
    const said = saidBy(body);
    for (const field of FIELDS) if (!item.not_known.includes(field)) assert.deepEqual(item[field], said[field], `${name}: ${field}`);
    assert.deepEqual(item.not_known, untold[name] ?? [], `${name}: what is not known`);
  }
  return reads;
}

const start = async (api, agentId, content, extra = {}) => {
  const res = await api("POST", `/agents/${agentId}/runs`, { input: { content }, ...extra });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return res.body.run_id;
};
const made = async (api, ...agents) => {
  for (const body of agents) assert.equal((await api("POST", "/agents", body)).status, 201);
};
const capability = async (api) => (await api("GET", "/capabilities")).body.features.runs_rest;

/** Waits until no runner holds any of `ids` and no message of theirs waits, twice a second apart. */
async function quiet(store, ids) {
  const still = async () => {
    for (const id of ids) {
      const row = await store.runs.get(id);
      if (row.runner !== null && row.claimedUntil >= Date.now()) return false;
      if ((await store.commands(id, 0)).some((command) => command.takenAt === null && command.refused === null)) return false;
    }
    return true;
  };
  await until(async () => (await still()) && (await sleep(1_000), await still()), "the runs are quiet", 60_000);
}

/** Run `id` claimed by hand, given a journal of `steps` steps, and ended. */
async function laid(store, id, steps, { state = "ended" } = {}) {
  const claim = await store.claim(id, "by-hand", { leaseMs: 3_600_000 });
  const journal = store.journal(claim);
  const writes = [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: "Go on." }] }] } }];
  for (let step = 1; step < steps; step++) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Step ${step}.` }] }] } });
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  if (state) await store.runs.update(claim, { state, costUsd: 0 });
  return claim;
}

/** A failed last save of ended run `id`, and with `landed` a later save of the same computer. */
async function lostSave(store, id, { landed = false } = {}) {
  const { epoch } = await store.runs.get(id);
  const claim = { runId: id, epoch: epoch - 1 };
  assert.equal(await store.runs.copyLostAfterEnd(claim, { ...LOST, at: Date.now() }), true);
  if (landed) assert.equal(await store.runs.folderSavedAfterEnd(claim, { words: "Saved now.", computer: LOST.computer, at: Date.now() }), true);
}

test("for runs in every state, each field is what the run's own read says", { timeout: 240_000 }, async (t) => {
  withEnv(t, { AGENTRUN_RUN_TEAMS: "1", AGENTRUN_RUN_WAKES: "1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const live = await served(t, { faux: FAUX_REST, childRuns: {} });
  const { api, data, store } = live;
  assert.equal(await capability(api), true);
  await made(api, agent("one"), agent("asks", { tools: ["ask_person"] }), agent("lead", { tools: ["team"], tool_settings: { team: { agents: ["one"] } } }));
  const held = `Answer once ${join(data, "never")} exists.`;
  const table = {};
  table.completed = await start(api, "one", "What is six times seven?");
  await follow(api, table.completed, ["completed"]);
  table.failed = await start(api, "one", "Fail now.");
  await follow(api, table.failed, ["failed"]);
  table.cancelled = await start(api, "one", held);
  await follow(api, table.cancelled, ["working"]);
  assert.equal((await api("POST", `/runs/${table.cancelled}/cancel`)).status, 202);
  await follow(api, table.cancelled, ["cancelled"]);
  table.atRest = await start(api, "one", held);
  await follow(api, table.atRest, ["working"]);
  assert.equal((await api("POST", `/runs/${table.atRest}/stop`)).status, 200);
  await follow(api, table.atRest, ["input_required"]);
  table.parked = await start(api, "asks", "Pick a region.");
  await follow(api, table.parked, ["input_required"]);
  table.lead = await start(api, "lead", `Calls ${JSON.stringify([["team", { action: "start", agent_id: "one", name: "a", content: "Hello." }]])}`);
  table.worker = await until(async () => (await api("GET", `/runs?label=started_by:${table.lead}`)).body.runs.find((run) => run.team?.lead === table.lead)?.run_id, "the worker's run", 60_000);
  await follow(api, table.worker, ["completed"]);
  await follow(api, table.lead, ["completed"], { deadlineMs: 60_000 });
  table.working = await start(api, "one", held);
  await until(async () => (await api("GET", `/runs/${table.working}`)).body.cost.tokens?.requests === 1, "the working run has asked its model", 30_000);
  await quiet(store, Object.values(table).filter((id) => id !== table.working));
  await live.listingSettled();

  const reads = await compare(api, table);
  assert.deepEqual(Object.fromEntries(Object.entries(reads).map(([name, read]) => [name, read.status])), { completed: "completed", failed: "failed", cancelled: "cancelled", atRest: "input_required", parked: "input_required", lead: "completed", worker: "completed", working: "working" });
  assert.equal(reads.lead.team.workers, 1);
  assert.equal(reads.worker.team.lead, table.lead);
});

test("for a run on an existing computer, with a kept one, without an earlier run's files, and with a lost save, each field is what the run's own read says", { timeout: 180_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ARCHIL_API_KEY: "not-a-secret", AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-east-1", E2B_API_KEY: "not-a-secret", OPENROUTER_API_KEY: "not-a-secret" });
  const server = await served(t, { runner: false, faux: undefined, harnesses: false, tokens: [{ id: "host", token: HOST }], existingComputerTokens: ["host"], launchHook: { url: "http://127.0.0.1:9/hook", secret: mintSecret() } });
  const api = client(server.baseUrl, HOST);
  const { store } = server;
  await made(api, agent("one"), agent("mender", { harness: "pi", computer: { kind: "sandbox", provider: "e2b" }, tools: ["read", "write", "edit", "bash"] }));
  /** A run of an agent on a `kind` computer, parked with its computer kept. Written to the store: a server on this machine
   *  takes no start of one. */
  const kept = async (kind) => {
    await store.agents.create({ id: kind, name: kind }, { id: `rev-${kind}`, kind: "agentic", body: { instructions: "Answer.", computer: { kind, provider: "e2b" } } });
    const id = `run_kept_${kind}`;
    await store.runs.create({ id, agentId: kind, revisionId: `rev-${kind}` });
    const claim = await laid(store, id, 1, { state: null });
    await store.settings.put(keptKeyOf(id), { provider: "e2b", kind, id: "box-1", name: "box-1", epoch: claim.epoch, until: Date.now() + 3_600_000 });
    await store.runs.update(claim, { state: "parked" });
    return id;
  };
  const ended = async () => {
    const id = await start(api, "one", "Go on.");
    await laid(store, id, 2);
    return id;
  };
  const table = {};
  table.existing = await start(api, "mender", "Mend the build.", { computer: { kind: "sandbox", provider: "archil", existing: "machine-0a1b2c", folder: "/work/repo" } });
  table.keptComputer = await kept("sandbox");
  // A desktop that is up: who drives it is its journal's, which this read does not take up.
  table.keptDesktop = await kept("desktop");
  const earlier = await ended();
  table.noFiles = await start(api, "one", "Go on.", { files_from_run: earlier });
  table.lostSave = await ended();
  await lostSave(store, table.lostSave);
  // As a run from before the setting was kept.
  await onRows(server, "DELETE FROM settings WHERE key = ?", `folder_unsaved:${table.lostSave}`);
  table.savedSince = await ended();
  await lostSave(store, table.savedSince, { landed: true });
  await server.listingSettled();

  const reads = await compare(api, table, { keptDesktop: ["computer"] });
  assert.equal(reads.existing.computer.existing, true);
  assert.equal(reads.keptDesktop.computer.state, "ready");
  assert.equal(reads.keptComputer.computer.state, "ready", "its computer is kept while it is parked");
  assert.equal(reads.noFiles.not_exportable, "files_incomplete");
  // A lost save is told from the run's own notes: no setting says it.
  assert.equal(await store.settings.get(`folder_unsaved:${table.lostSave}`), undefined);
  assert.equal((await one(api, table.lostSave)).folder_sync_failed, true);
  assert.ok(reads.lostSave.folder_sync_failed);
  assert.equal((await one(api, table.savedSince)).folder_sync_failed, false, "a later save of the same computer landed");
  assert.equal(reads.savedSince.folder_sync_failed, undefined);
});

test("a run that is not over, with no kept list item or an outdated one, has no status here, and none is built", { timeout: 120_000 }, async (t) => {
  const server = await served(t, { runner: false });
  const { api, store } = server;
  await made(api, agent("one"));
  const id = await start(api, "one", "Hello.");
  const listing = async () => (await store.runs.listings([id]))[0];
  const untold = async () => {
    const before = await listing();
    const item = await one(api, id);
    assert.deepEqual([item.found, item.status, item.state, item.not_known], ["yes", null, null, ["status", "state"]]);
    assert.deepEqual(await listing(), before, "nothing was built");
    return before;
  };
  assert.equal((await untold()).listing, null);
  await server.listingSettled();
  await compare(api, { queued: id });
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "And then?" })).status, 202);
  const outdated = await untold();
  assert.deepEqual([outdated.listing !== null, outdated.behind], [true, true]);
});

test("a store read that fails for one run names its fields for that run, and the other runs are whole", { timeout: 120_000 }, async (t) => {
  const server = await served(t);
  const { api } = server;
  await made(api, agent("one"));
  const ids = [];
  for (const content of ["One.", "Two."]) {
    ids.push(await start(api, "one", content));
    await follow(api, ids.at(-1), ["completed"]);
  }
  const [bad, good] = ids;
  await quiet(server.store, ids);
  await server.listingSettled();
  const whole = await restOf(api, ids);
  assert.deepEqual(whole.map((item) => item.not_known), [[], []]);
  const failing = async (call, fields, found = "yes") => {
    server.on[call] = (id) => {
      if (id === bad) throw new Error("a read that fails");
    };
    const [first, second] = await restOf(api, ids);
    delete server.on[call];
    assert.deepEqual([first.found, first.not_known], [found, fields], call);
    for (const field of FIELDS) if (!fields.includes(field)) assert.deepEqual(first[field], whole[0][field], `${call}: ${field}`);
    assert.deepEqual(second, whole[1], `${call}: ${good} is whole`);
  };
  await failing("readJournal", ["folder_sync_failed"]);
  // A rule that reads a failed launch as "none" tells nothing of it here.
  await failing("runs.launch", ["computer", "not_exportable", "folder_sync_failed"]);
  await failing("runs.listings", []);
  await failing("runs.get", FIELDS, "not_known");
});

test("a deleted run, an unknown one, one of another workspace and one the caller may not read", { timeout: 120_000 }, async (t) => {
  const scoped = `not-a-secret-scoped-${"0".repeat(24)}`;
  const server = await served(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token: scoped }, { id: "ops", token: HOST }], workspaceTokens: ["v2"] });
  const caller = client(server.baseUrl, scoped);
  const operator = client(server.baseUrl, HOST);
  const [mine, theirs] = ["team:one", "team:two"].map((name) => (method, path, body) => caller(method, path, body, { "agentrun-workspace": name }));
  const runs = [];
  for (const api of [mine, theirs]) {
    const created = await api("POST", "/agents", { definition: { version: 1, name: "One", instructions: "Answer.", skills: [], tools: [] } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    runs.push(await start(api, created.body.agent_id, "Hello."));
    runs.push(await start(api, created.body.agent_id, "Bye."));
  }
  const [kept, deleted, other] = runs;
  await laid(server.store, deleted, 2);
  assert.equal((await operator("DELETE", `/runs/${deleted}`)).status, 204);
  const ids = [deleted, "run_nobody", other, "not a run!", kept];
  const items = await restOf(mine, ids);
  assert.deepEqual(items.map((item) => item.found), ["deleted", "no", "no", "no", "yes"]);
  assert.deepEqual(items.slice(1, 4), ["run_nobody", other, "not a run!"].map((run_id) => ({ run_id, found: "no" })), "all alike");
  for (const [at, id] of ids.entries()) assert.equal((await mine("GET", `/runs/${encodeURIComponent(id)}`)).status, { deleted: 410, no: 404, yes: 200 }[items[at].found], id);
  // The operator's unscoped token reads every workspace's, as the single read does.
  assert.deepEqual((await restOf(operator, [kept, other])).map((item) => item.found), ["yes", "yes"]);
});

/** A scoped server with an ended run of workspace `team:a` (`runs.a`) and one of `team:b` (`runs.b`), two places of
 *  ended builds, and `behind(holder, held, api)`: `api`'s call for both runs once it has waited for the places two calls
 *  of `holder` held, each at its run `held`. */
async function twoWorkspaces(t) {
  const scoped = `not-a-secret-scoped-${"0".repeat(24)}`;
  const server = await served(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token: scoped }, { id: "ops", token: HOST }], workspaceTokens: ["v2"] });
  const caller = client(server.baseUrl, scoped);
  const operator = client(server.baseUrl, HOST);
  const [a, b] = ["team:a", "team:b"].map((name) => (method, path, body) => caller(method, path, body, { "agentrun-workspace": name }));
  const runs = {};
  for (const [name, api] of [["a", a], ["b", b]]) {
    const created = await api("POST", "/agents", { definition: { version: 1, name: "One", instructions: "Answer.", skills: [], tools: [] } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    runs[name] = await start(api, created.body.agent_id, "Hello.");
    await laid(server.store, runs[name], 2);
  }
  await server.listingSettled();
  const ids = [runs.a, runs.b];

  const bounds = { ...endedBuilds };
  const { inPlace } = KeptAnswers.prototype;
  let lined = 0;
  KeptAnswers.prototype.inPlace = function (...args) {
    const answer = inPlace.apply(this, args);
    lined++;
    return answer;
  };
  t.after(() => (Object.assign(endedBuilds, bounds), (KeptAnswers.prototype.inPlace = inPlace)));
  Object.assign(endedBuilds, { places: 2, perWorkspace: 2 });

  const behind = async (holder, held, api) => {
    const gate = Promise.withResolvers();
    let holding = 0;
    server.on.snapshot = (run) => (holding < 2 ? (holding++, gate.promise.then(run)) : run());
    const holders = [1, 2].map(() => restOf(holder, [held]));
    await until(() => holding === 2, "both places are held");
    const before = lined;
    const waiting = restOf(api, ids);
    await until(() => lined > before, "the call is in the line");
    gate.resolve();
    const [items] = await Promise.all([waiting, ...holders]);
    delete server.on.snapshot;
    return items;
  };
  return { server, runs, ids, a, b, operator, behind };
}
const found = (items) => items.map((item) => item.found);

test("a call of a workspace that waited behind calls with no workspace reads another's run as missing", { timeout: 120_000 }, async (t) => {
  const { runs, ids, a, operator, behind } = await twoWorkspaces(t);
  const alone = await restOf(a, ids);
  assert.deepEqual(found(alone), ["yes", "no"]);
  assert.deepEqual(await behind(operator, runs.a, a), alone);
});

test("a call of a workspace that waited behind another workspace's calls reads as its own", { timeout: 120_000 }, async (t) => {
  const { runs, ids, a, b, behind } = await twoWorkspaces(t);
  const alone = await restOf(a, ids);
  assert.deepEqual(found(alone), ["yes", "no"]);
  assert.deepEqual(await behind(b, runs.b, a), alone);
});

test("a call with no workspace that waited behind a workspace's calls reads as it would without waiting", { timeout: 120_000 }, async (t) => {
  const { runs, ids, a, operator, behind } = await twoWorkspaces(t);
  const alone = await restOf(operator, ids);
  assert.deepEqual(found(alone), ["yes", "yes"]);
  assert.deepEqual(await behind(a, runs.a, operator), alone);
});

test("no id, more than 50, one twice, or anything else in the query is 422; `rest` is never a run's id", { timeout: 120_000 }, async (t) => {
  const server = await served(t, { runner: false });
  const { api } = server;
  assert.equal(await capability(api), true);
  await made(api, agent("one"));
  const id = await start(api, "one", "Hello.");
  const many = Array.from({ length: 51 }, (_, at) => `run_${at}`);
  for (const [search, reason] of [["", "missing"], [`?${query(many)}`, "too_many"], [`?${query([id, id])}`, "duplicate"], ["?run=", "invalid"], [`?${query([id])}&limit=1`, "unknown_field"]]) {
    const res = await api("GET", `/runs/rest${search}`);
    assert.deepEqual([res.status, res.body.error?.fields?.[0]?.reason], [422, reason], `${search}: ${JSON.stringify(res.body)}`);
  }
  assert.equal((await restOf(api, many.slice(0, 50))).length, 50);
  const read = await api("GET", `/runs/${id}`);
  assert.deepEqual([read.status, read.body.run_id], [200, id]);
  assert.equal((await api("GET", "/runs/restful")).status, 404);
});

test("once the time is used up, the runs it did not reach are named as not known", { timeout: 120_000 }, async (t) => {
  const server = await served(t, { runner: false });
  const { api, store } = server;
  await made(api, agent("one"));
  const ids = [];
  for (const content of ["One.", "Two.", "Three."]) {
    ids.push(await start(api, "one", content));
    await laid(store, ids.at(-1), 2);
  }
  await server.listingSettled();
  const clock = { ...runsRest };
  t.after(() => Object.assign(runsRest, clock));
  let now = 0;
  runsRest.now = () => now;
  server.on.snapshot = async (run) => {
    const answer = await run();
    now += runsRest.budgetMs;
    return answer;
  };
  const [first, ...rest] = await restOf(api, ids);
  assert.deepEqual([first.found, first.not_known], ["yes", []]);
  for (const item of rest) assert.deepEqual([item.found, item.not_known], ["yes", FIELDS]);
  // The time runs out after the first look: that run is told it is there, and no other is asked after.
  delete server.on.snapshot;
  now = 0;
  server.on["runs.get"] = () => void (now = runsRest.budgetMs);
  const looked = await restOf(api, ids);
  assert.deepEqual(looked.map((item) => [item.found, item.not_known]), [["yes", FIELDS], ["not_known", FIELDS], ["not_known", FIELDS]]);
});

test("a call whose time is up when its place comes is refused as one that got none, and asks after no run", { timeout: 120_000 }, async (t) => {
  const server = await served(t, { runner: false });
  const { api, store } = server;
  await made(api, agent("one"));
  const ids = [];
  for (const content of ["One.", "Two."]) {
    ids.push(await start(api, "one", content));
    await laid(store, ids.at(-1), 2);
  }
  const [holder, late] = ids;
  await server.listingSettled();
  const bounds = { ...endedBuilds };
  const clock = { ...runsRest };
  t.after(() => (Object.assign(endedBuilds, bounds), Object.assign(runsRest, clock)));
  Object.assign(endedBuilds, { places: 1, perWorkspace: 1 });
  let now = 0;
  let looks = 0;
  runsRest.now = () => (looks++, now);

  // The only place, held at its call's first run.
  const gate = Promise.withResolvers();
  const held = Promise.withResolvers();
  server.on.snapshot = (run) => {
    delete server.on.snapshot;
    held.resolve();
    return gate.promise.then(run);
  };
  const holding = restOf(api, [holder]);
  await held.promise;
  const asked = [];
  server.on["runs.get"] = (id) => void asked.push(id);
  const before = looks;
  const waiting = api("GET", `/runs/rest?${query([late])}`);
  // Its time has begun, and it waits for the place.
  await until(() => looks > before, "the second call has arrived");
  now += runsRest.budgetMs;
  gate.resolve();
  const refused = await waiting;
  assert.deepEqual([refused.status, refused.body.error?.details?.reason, refused.headers.get("retry-after")], [503, "reads_full", "5"], JSON.stringify(refused.body));
  await holding;
  assert.ok(!asked.includes(late), "no run of the refused call was read");
  // The next call is served.
  assert.deepEqual((await restOf(api, [late])).map((item) => [item.found, item.not_known]), [["yes", []]]);
});

test("a message that waits, or a turn that has just begun, is never read as the run's earlier rest", { timeout: 120_000 }, async (t) => {
  const first = await served(t);
  await made(first.api, agent("one"));
  const ids = [];
  for (const content of ["One.", "Two."]) {
    ids.push(await start(first.api, "one", content));
    await follow(first.api, ids.at(-1), ["completed"]);
  }
  await quiet(first.store, ids);
  await first.listingSettled();
  await compare(first.api, { waiting: ids[0], begun: ids[1] });
  await first.stop();
  const server = await served(t, { data: first.data, runner: false });
  const { api, store } = server;
  await server.listingSettled();
  const rests = async (id) => assert.equal((await one(api, id)).status, "completed");
  const moved = async (id) => {
    const item = await one(api, id);
    assert.ok(["queued", "working", null].includes(item.status), JSON.stringify(item));
    assert.ok(item.status !== null || item.not_known.includes("status"));
    assert.notEqual(item.state, "idle");
  };
  // A run at rest gets a message: the read right after it never says that it rests, with no step written yet.
  for (const id of ids) {
    await rests(id);
    assert.equal((await api("POST", `/runs/${id}/messages`, { content: "And then?" })).status, 202);
    await moved(id);
  }
  assert.ok(await store.claim(ids[1], "by-hand", { leaseMs: 60_000 }));
  await moved(ids[1]);
  await server.listingSettled();
  await compare(api, { waiting: ids[0], begun: ids[1] });
});

for (const teams of [false, true]) {
  test(`a message that reaches a run between its first and last field never mixes before and after (teams ${teams ? "on" : "off"})`, { timeout: 120_000 }, async (t) => {
    if (teams) withEnv(t, { AGENTRUN_RUN_TEAMS: "1", AGENTRUN_RUN_WAKES: "1" });
    const first = await served(t);
    await made(first.api, agent("one"));
    const ids = [];
    // Mid-scan (the last field), mid-fields, and after every run's snapshot (the teams' read).
    for (const content of ["One.", "Two.", "Three."]) {
      ids.push(await start(first.api, "one", content));
      await follow(first.api, ids.at(-1), ["completed"]);
    }
    await quiet(first.store, ids);
    await first.stop();
    const server = await served(t, { data: first.data, runner: false });
    const { api } = server;
    await server.listingSettled();
    const before = await restOf(api, ids);
    // The run whose journal is being scanned: a page's read says no run's id of its own.
    let scanning;
    server.on.readJournal = (asked) => void (scanning = asked);
    for (const [at, call] of ["journal.scanEntries", "runs.launch", ...(teams ? ["triggers.workersOf"] : [])].entries()) {
      const id = ids[at];
      let sent;
      server.on[call] = (asked) => {
        if (sent || (call === "journal.scanEntries" && scanning !== id) || (call === "runs.launch" && asked !== id)) return;
        sent = api("POST", `/runs/${id}/messages`, { content: "And then?" });
        // SQLite's write waits for the snapshot that is open, so only Postgres can be waited for inside one.
        if (onPostgres || call === "triggers.workersOf") return sent.then(() => {});
      };
      const item = await one(api, id);
      delete server.on[call];
      assert.equal((await sent).status, 202, call);
      if (call === "triggers.workersOf") assert.deepEqual(item.not_known, FIELDS, "the run moved after its fields were read");
      else if (item.not_known.length === 0) assert.deepEqual(item, before[at], `${call}: the state before`);
      else assert.deepEqual(item.not_known, FIELDS, call);
    }
  });
}

test("a long run's Timeline is not built and its journal is scanned once; an ended run with no list item has its status", { timeout: 120_000 }, async (t) => {
  const server = await served(t);
  const { api, store } = server;
  await made(api, agent("one"));
  const table = {};
  table.completed = await start(api, "one", "What is six times seven?");
  await follow(api, table.completed, ["completed"]);
  table.failed = await start(api, "one", "Fail now.");
  await follow(api, table.failed, ["failed"]);
  await quiet(store, Object.values(table));
  await server.stop();
  const byHand = await served(t, { data: server.data, runner: false });
  table.long = await start(byHand.api, "one", "Go on.");
  await laid(byHand.store, table.long, 2_000);

  const rendered = [];
  const scans = { journals: [], pages: 0 };
  timelineRenders.seen = (id) => rendered.push(id);
  t.after(() => delete timelineRenders.seen);
  byHand.on.readJournal = (id) => void scans.journals.push(id);
  byHand.on["journal.scanEntries"] = () => void scans.pages++;
  const listings = async () => (await byHand.store.runs.listings(Object.values(table))).map((row) => row.listing);
  const before = await listings();
  assert.deepEqual(before, [null, null, null]);
  const long = await one(byHand.api, table.long);
  assert.deepEqual([rendered, scans.journals, scans.pages], [[], [table.long], 4]);
  assert.equal(long.folder_sync_failed, false);
  const ended = await restOf(byHand.api, [table.completed, table.failed]);
  assert.deepEqual(ended.map((item) => [item.status, item.state, item.not_known]), [["completed", "idle", []], ["failed", "idle", []]]);
  assert.deepEqual(await listings(), before, "nothing was built");
  assert.deepEqual(rendered, []);
  await compare(byHand.api, { completed: table.completed, failed: table.failed });
});

test("calls of 50 long runs leave other reads their turn", { timeout: 420_000 }, async (t) => {
  const first = await served(t, { runner: false });
  await made(first.api, agent("one"));
  const ids = [];
  for (let at = 0; at < 50; at++) {
    ids.push(await start(first.api, "one", `Run ${at}.`));
    await laid(first.store, ids.at(-1), 2_000);
  }
  const short = await start(first.api, "one", "Short.");
  await laid(first.store, short, 1, { state: null });
  await first.listingSettled();
  const { api } = first;

  let begun;
  const atWork = new Promise((resolve) => (begun = resolve));
  first.on.readJournal = () => void begun();
  let over = 0;
  const call = () => restOf(api, ids).then((items) => (over++, items));
  const long = call();
  await atWork;
  assert.equal((await api("GET", `/runs/${short}`)).status, 200);
  assert.equal(over, 0, "the short read was answered while the long call was at work");
  await long;

  const both = [call(), call()];
  const [list, read] = await Promise.all([api("GET", "/runs?limit=10"), api("GET", `/runs/${short}`)]);
  assert.deepEqual([list.status, read.status, read.body.status], [200, 200, "working"]);
  assert.equal(over, 1, "both answered while the two calls were at work");
  for (const items of await Promise.all(both)) assert.equal(items.length, 50);
});

test("a call holds one place of ended runs' builds, is refused as they are, and gives it back however it ends", { timeout: 120_000 }, async (t) => {
  const server = await served(t);
  const { api } = server;
  await made(api, agent("one"));
  const id = await start(api, "one", "Hello.");
  await follow(api, id, ["completed"]);
  const never = await start(api, "one", "Bye.");
  await follow(api, never, ["completed"]);
  await quiet(server.store, [id, never]);
  // Ended long enough ago that its read's build takes a place (kept-answers.ts).
  await onRows(server, "UPDATE runs SET ended_at = ? WHERE id = ?", Date.now() - 3_600_000, never);
  const bounds = { ...endedBuilds };
  const clock = { ...runsRest };
  t.after(() => (Object.assign(endedBuilds, bounds), Object.assign(runsRest, clock)));
  Object.assign(endedBuilds, { places: 1, perWorkspace: 1, waitMs: 300 });

  /** Holds the next call at its first run until the answer is called. */
  const hold = () => {
    const gate = Promise.withResolvers();
    const reached = Promise.withResolvers();
    server.on.snapshot = (run) => {
      delete server.on.snapshot;
      reached.resolve();
      return gate.promise.then(run);
    };
    return { reached: reached.promise, release: () => gate.resolve() };
  };
  const full = async (path, headers) => {
    const res = await api("GET", path, undefined, headers);
    assert.deepEqual([res.status, res.body.error?.details?.reason, res.headers.get("retry-after")], [503, "reads_full", "5"], `${path}: ${JSON.stringify(res.body)}`);
  };
  const free = async () => void (await restOf(api, [id]));

  const first = hold();
  const holding = restOf(api, [id]);
  await first.reached;
  await full(`/runs/rest?${query([id])}`);
  await full(`/runs/rest?${query([id])}`, { prefer: "wait=0" });
  // The same places as an ended run's build: this run's own read finds none.
  await full(`/runs/${never}`);
  first.release();
  await holding;
  await free();

  // A call that fails.
  let asked = 0;
  runsRest.now = () => {
    if (++asked > 1) throw new Error("a clock that fails");
    return 0;
  };
  assert.equal((await api("GET", `/runs/rest?${query([id])}`)).status, 500);
  runsRest.now = clock.now;
  await free();

  // A call its caller leaves.
  const left = hold();
  const gone = new AbortController();
  const request = fetch(`${server.baseUrl}/runs/rest?${query([id, never])}`, { headers: { authorization: `Bearer ${server.token}` }, signal: gone.signal }).catch((error) => error.name);
  await left.reached;
  gone.abort();
  assert.equal(await request, "AbortError");
  await sleep(100);
  left.release();
  await until(async () => (await api("GET", `/runs/rest?${query([id])}`, undefined, { prefer: "wait=0" })).status === 200, "the place is free again", 10_000);
});
