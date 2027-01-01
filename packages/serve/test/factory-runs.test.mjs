import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { factoryRunsPage } from "../dist/factory-runs.js";
import { keptFactory, listingOverStore, pageCut, summaryOverStore } from "../dist/store-view.js";
import { connect, connectable, deliver } from "./github-support.mjs";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";
import { pageWakes, runWakesOf } from "../dist/run-wake-view.js";
import { AGENT_ARCHIVED, REMOVED_BY_PERSON, RUN_STOPPED, WAKE_KEPT_TOO_LONG, WAKE_UNHEARD, wakeTarget } from "../dist/run-wakes.js";
import { openStore } from "../dist/store/index.js";
import { raw, serverStoreOnTarget } from "./store-target.mjs";
import { serve, withEnv } from "./support.mjs";
import { schemaProblems } from "./schema-support.mjs";
import { firings, made } from "./trigger-support.mjs";

const url = (query = "scope=active") => new URL(`https://run.test/v2/runs?${query}`);
// The page hands its rows to its caller together (factoryRunsPage): here each is its id alone.
const brief = async (rows) => rows.map((row) => ({ run_id: row.id }));
const launch = { body: { input: { content: "Work." }, title: "Work", place: { mode: "runner" } } };
async function make(store, id, { state, outcome, agent = "agent-1", revision = "rev-1", labels, endedAt = T0 + 1000 } = {}) {
  await store.runs.create({ id, agentId: agent, revisionId: revision, ...(labels ? { labels } : {}) }, launch);
  if (!state || state === "queued") return;
  const claim = await store.claim(id, "runner-test", { leaseMs: 60_000 });
  if (state === "running") return;
  if (state === "parked") return store.release(claim, { state: "parked" });
  await store.runs.update(claim, { state, outcome, endedAt });
}

test("factory active selects old work before limiting history; continuable, parked and archived executions stay visible", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  await store.agents.create({ id: "workflow", name: "Workflow" }, { id: "workflow-rev", kind: "workflow", body: { workflow: {} } });
  for (const [id, state, outcome] of [["old-queued", "queued"], ["old-running", "running"], ["old-parked", "parked"], ["old-stopped", "stopped", "stopped"], ["old-archived", "queued"]]) await make(store, id, { state, outcome });
  await store.runs.archive("old-archived", true);
  clock.now += 10_000;
  for (let n = 0; n < 125; n++) await make(store, `history-${n}`, { state: "ended", outcome: "completed" });
  await make(store, "cancelled", { state: "stopped", outcome: "cancelled" });
  await make(store, "workflow-stopped", { state: "stopped", outcome: "stopped", agent: "workflow", revision: "workflow-rev" });
  await make(store, "review", { state: "ended", outcome: "escalated" });
  await make(store, "failed", { state: "failed" });
  await make(store, "archived-review", { state: "ended", outcome: "escalated" });
  await store.runs.archive("archived-review", true);
  await make(store, "archived-failed", { state: "failed" });
  await store.runs.archive("archived-failed", true);
  await store.importRun({ id: "imported-review", agentId: "agent-1", revisionId: "rev-1", importedFrom: { source: "codex", session: "imported" }, launch, outcome: "escalated", costUsd: null, summary: null, startedAt: clock.now, endedAt: clock.now, transcript: [] });
  const opened = [];
  const page = await factoryRunsPage(store, url(), {}, async rows => { opened.push(...rows.map(row => row.id)); return brief(rows); }, () => clock.now);
  assert.deepEqual(opened.sort(), ["old-archived", "old-parked", "old-queued", "old-running", "old-stopped"]);
  assert.equal(page.next_cursor, null);
  assert.equal(page.scope, "active");
  assert.equal(page.observed_at, new Date(clock.now).toISOString());
  assert.deepEqual((await factoryRunsPage(store, url("scope=review"), {}, brief)).runs.map(r => r.run_id).sort(), ["failed", "review"]);
  await store.agents.archive("agent-1", true);
  assert.equal((await factoryRunsPage(store, url(), {}, brief)).runs.length, 5, "an archived agent can still have active work");
  assert.deepEqual((await factoryRunsPage(store, url("scope=review"), {}, brief)).runs, [], "archived terminal history is acknowledged");
});

test("factory keysets survive changing membership and tie timestamps, with bounded per-page reads", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  for (const id of ["run-a", "run-b", "run-c", "run-d"]) await make(store, id);
  const opened = [];
  const first = await factoryRunsPage(store, url("scope=active&limit=2"), { agent: "agent-1" }, async rows => { opened.push(...rows.map(row => row.id)); return brief(rows); });
  assert.deepEqual(opened, ["run-d", "run-c"]);
  assert.ok(first.next_cursor);
  const claim = await store.claim("run-d", "finisher", { leaseMs: 60_000 });
  await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: clock.now });
  clock.now += 1000;
  await make(store, "run-new");
  const next = await factoryRunsPage(store, url(`scope=active&limit=2&cursor=${first.next_cursor}`), { agent: "agent-1" }, brief);
  assert.deepEqual(next.runs.map(r => r.run_id), ["run-b", "run-a"]);
  assert.equal(next.next_cursor, null);
  for (const [query, filter] of [["scope=review", { agent: "agent-1" }], ["scope=active", {}], ["scope=active", { agent: "agent-1", revision: "rev-1" }]]) {
    await assert.rejects(factoryRunsPage(store, url(`${query}&cursor=${first.next_cursor}`), filter, brief), { code: "bad_request" });
  }
});

test("factory rejects malformed cursors and filters before querying", async () => {
  const store = { runs: { list: () => { throw new Error("must not read"); } } };
  for (const query of ["scope=unknown", "scope=active&status=working", "scope=active&archived=false", "scope=active&label=team", "scope=active&label=team:a&label=team:b", "scope=active&limit=0", "scope=active&limit=101", "scope=active&limit=1.5", "scope=active&cursor=0", `scope=active&cursor=factory.${Buffer.from(JSON.stringify({ version: 1, scope: "active", before: { startedAt: 1, id: "bad/id" } })).toString("base64url")}`]) {
    await assert.rejects(factoryRunsPage(store, url(query), {}, brief), { code: "bad_request" }, query);
  }
  await assert.rejects(factoryRunsPage(store, url(), { revision: "bad/id" }, brief), { code: "bad_request" });
});

test("each factory scope keeps to one label, page after page, and its cursor to that label", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  for (const n of [1, 2, 3]) {
    for (const team of ["a", "b"]) {
      clock.now += 1;
      await make(store, `open-${team}${n}`, { labels: { team } });
      await make(store, `failed-${team}${n}`, { state: "failed", labels: { team } });
    }
    await make(store, `open-none${n}`);
    await make(store, `failed-none${n}`, { state: "failed" });
  }
  // needs_person reads the summary's status too (needsPerson).
  const read = async (rows) => rows.map((row) => ({ run_id: row.id, status: row.state === "failed" ? "failed" : "working" }));
  for (const [scope, kind] of [["active", "open"], ["review", "failed"], ["needs_person", "failed"]]) {
    const page = (more) => factoryRunsPage(store, url(`scope=${scope}&limit=2&${more}`), {}, read);
    const first = await page("label=team:a");
    assert.deepEqual(first.runs.map((run) => run.run_id), [`${kind}-a3`, `${kind}-a2`], scope);
    const next = await page(`label=team:a&cursor=${first.next_cursor}`);
    assert.deepEqual([next.runs.map((run) => run.run_id), next.next_cursor], [[`${kind}-a1`], null], scope);
    for (const other of ["label=team:b", "agent="]) await assert.rejects(page(`${other}&cursor=${first.next_cursor}`), { code: "bad_request" }, `${scope} ${other}`);
  }
});

test("active factory includes independently stored internal workers while ordinary history and terminal review keep their boundary", async t => {
  // The internal worker a store still makes beside a person's run is an audit's shadow run (learn/audit.ts): its id is
  // the served run's after "audit.". A learning run of its own is no longer queued at a run's end.
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await make(store, "parent", { state: "ended", outcome: "completed" });
  await make(store, "audit.parent");
  assert.deepEqual((await factoryRunsPage(store, url(), {}, brief)).runs.map(r => r.run_id), ["audit.parent"]);
  const summary = await summaryOverStore(store, "audit.parent", { origin: "https://run.test", serverSecrets: () => [], factory: true });
  assert.equal(summary.factory.source, "managed");
  assert.equal(summary.factory.control, "managed");
  assert.equal(summary.factory.controls.cancel, true);
  assert.deepEqual((await store.runs.listed({ limit: 50 })).rows.map(({ row }) => row.id), ["parent"]);
  const worker = await store.claim("audit.parent", "runner-test", { leaseMs: 60_000 });
  await store.runs.update(worker, { state: "failed", endedAt: T0 + 2000 });
  assert.deepEqual((await factoryRunsPage(store, url("scope=review"), {}, brief)).runs, []);
  assert.deepEqual((await factoryRunsPage(store, url(), {}, brief)).runs, []);
});

test("HTTP factory scope carries metadata and cursor; ordinary history keeps its prior response", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider: "docker" } } });
  await make(store, "run-a");
  await make(store, "run-b");
  const scoped = await api("GET", "/runs?scope=active&limit=1");
  assert.equal(scoped.status, 200, JSON.stringify(scoped.body));
  assert.equal(scoped.body.scope, "active");
  assert.ok(scoped.body.observed_at);
  assert.ok(scoped.body.next_cursor);
  assert.equal(scoped.body.runs[0].factory.source, "managed");
  assert.equal(scoped.body.runs[0].computer.state, "starting");
  assert.equal(scoped.body.runs[0].computer.kind, "sandbox");
  const document = (await api("GET", "/openapi.json")).body;
  assert.deepEqual(schemaProblems(document, { $ref: "#/components/schemas/RunList" }, scoped.body), []);
  const agent = await api("GET", `/agents/agent-1/runs?scope=active&limit=1`);
  assert.equal(agent.status, 200, JSON.stringify(agent.body));
  assert.equal(agent.body.runs[0].run_id, "run-b");
  const history = await api("GET", "/runs?limit=1");
  assert.equal(history.status, 200);
  assert.equal("scope" in history.body, false);
  assert.equal("factory" in history.body.runs[0], false);
  assert.equal("computer" in history.body.runs[0], false);
  assert.equal((await api("GET", "/runs?scope=active&status=working")).status, 400);
});

test("the store reads the kept listings of the runs named in one read: each run's listing, mark and whether it is behind, a shadow run's too", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await make(store, "parent", { state: "ended", outcome: "completed" });
  await make(store, "audit.parent");
  assert.deepEqual(await store.runs.listings([]), []);
  const unbuilt = await store.runs.listings(["parent", "audit.parent", "no-such-run"]);
  assert.deepEqual(unbuilt.map((read) => read.id).sort(), ["audit.parent", "parent"], "a run there is none of has no entry");
  for (const read of unbuilt) assert.deepEqual([read.listing, read.behind, read.agentArchivedAt], [null, true, null], `${read.id}: never built, so behind`);
  const deps = { origin: "https://run.test", serverSecrets: () => [] };
  for (const { id, listMark } of unbuilt) assert.equal(await store.runs.putListing(id, listMark, await listingOverStore(store, id, deps)), true);
  const built = new Map((await store.runs.listings(["audit.parent", "parent"])).map((read) => [read.id, read]));
  for (const id of ["parent", "audit.parent"]) {
    const read = built.get(id);
    assert.equal(read.behind, false, `${id}: built at its mark`);
    assert.equal(read.listing.item.run_id, id);
    assert.equal("factory" in read.listing.item, false, "the list item is the runs list's own: the factory's part is kept beside it");
    assert.equal(read.listing.factory.activity.source, "managed");
    assert.equal("observation" in read.listing.factory.activity, false, "who observes the run now is read when it is listed, never kept");
    assert.deepEqual(read.listing.factory.observed, { basis: "runner" });
  }
  await store.agents.archive("agent-1", true);
  assert.ok((await store.runs.listings(["parent"]))[0].agentArchivedAt > 0, "its agent's archive time, as a list reads it");
  // A purged run is a tombstone: it has no listing to read, so a page that read its row before the purge builds none.
  const worker = await store.claim("audit.parent", "runner-test", { leaseMs: 60_000 });
  await store.runs.update(worker, { state: "failed", endedAt: T0 + 2000 });
  await store.runs.purge("audit.parent", { meters: null, spend: { usd: null }, learning: null });
  await store.runs.purge("parent", { meters: null, spend: { usd: null }, learning: null });
  assert.deepEqual(await store.runs.listings(["parent", "audit.parent"]), []);
});

test("what a listing keeps for the factory is cut again of a secret saved since its build, and a listing that kept none says so", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Work." }, title: "Work", place: { mode: "runner" }, repo: "example/project" } });
  const listing = await listingOverStore(store, "run-1", { origin: "https://run.test", serverSecrets: () => [] });
  assert.equal(keptFactory(listing, pageCut([])).activity.github.repository, "example/project");
  assert.equal(JSON.stringify(keptFactory(listing, pageCut(["example/project"]))).includes("example/project"), false, "a value that became a secret after the build is not shown from the kept part");
  const { factory: _factory, ...earlier } = listing;
  assert.equal(keptFactory(earlier, pageCut([])), undefined, "a listing an earlier server built keeps no factory part");
});

/** A run's factory fields but its watermark, which a kept listing holds as of its own build. */
const withoutVersion = ({ lifecycle_version: _version, ...factory }) => factory;

test("HTTP factory scope shows each run from its kept listing as the run's own factory read gives it, and as it stands after each write, with no lister pass between", { timeout: 120_000 }, async (t) => {
  // listerIdleMs Infinity: the lister builds only when asked, so a page after a write is the page's own build.
  const { api, store, baseUrl, listingSettled } = await serve(t, { runner: false, listerIdleMs: Infinity });
  await agentWithRevision(store);
  await make(store, "run-queued");
  await make(store, "run-failed", { state: "failed" });
  await store.runs.create({ id: "run-working", agentId: "agent-1", revisionId: "rev-1" }, launch);
  const claim = await store.claim("run-working", "runner-test", { leaseMs: 600_000 });
  await listingSettled();
  const pageOf = async (scope) => {
    const answer = await api("GET", `/runs?scope=${scope}`);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return new Map(answer.body.runs.map((run) => [run.run_id, run]));
  };
  const deps = { origin: new URL(baseUrl).origin, serverSecrets: () => [], factory: true };
  const sameAsRead = async (page, why) => {
    for (const [id, item] of page) {
      const read = await summaryOverStore(store, id, deps);
      assert.deepEqual(withoutVersion(item.factory), withoutVersion(read.factory), `${why}: ${id} shows the factory fields its own read gives`);
      for (const key of ["status", "state", "ended_at", "pending", "error", "title", "agent_id"]) assert.deepEqual(item[key], read[key], `${why}: ${id} shows ${key} as its own read does`);
      assert.ok(BigInt(item.factory.lifecycle_version) <= BigInt(read.factory.lifecycle_version), `${why}: ${id}'s watermark is its listing's build's, never later than now`);
    }
  };
  const active = await pageOf("active");
  assert.deepEqual([...active.keys()].sort(), ["run-queued", "run-working"]);
  assert.deepEqual(active.get("run-working").factory.observation, { basis: "runner", status: "current", last_seen_at: null }, "a held run is observed now, by its row's claim");
  assert.equal(active.get("run-queued").factory.observation.status, "unreported");
  await sameAsRead(active, "built by the lister");
  await sameAsRead(await pageOf("review"), "built by the lister");
  assert.deepEqual(await pageOf("active"), active, "an unchanged board reads the same again");

  // A listing an earlier server built is current and keeps nothing for the factory: the page builds it again, once, and
  // writes it back with its factory part.
  const [{ listing: built, listMark }] = await store.runs.listings(["run-queued"]);
  const { factory: _factory, ...earlier } = built;
  assert.equal(await store.runs.putListing("run-queued", listMark, { ...earlier, status: "queued", live: false, until: null, flags: 0 }), true);
  assert.equal("factory" in (await store.runs.listings(["run-queued"]))[0].listing, false, "as an earlier server left it");
  assert.deepEqual((await pageOf("active")).get("run-queued"), active.get("run-queued"), "shown as before, from a build of its own");
  const [again] = await store.runs.listings(["run-queued"]);
  assert.deepEqual([again.behind, again.listing.factory.activity.source], [false, "managed"], "and kept, so the next page reads the row alone");

  // A journal commit alone moves the run's mark: the next page builds that run again and shows its new child.
  await commitWrites(store.journal(claim), [
    { type: "conversation", value: { id: 1 } },
    { type: "entry", value: { id: 2, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: "child-call", name: "subagent", arguments: { prompt: "Review" } }], timestamp: T0, usage: { cost: { total: 0 } } }] } },
    { type: "task", value: { id: 3, conversationId: 1, kind: "pi.tool", version: 1, input: { assistant: 2, callId: "child-call" }, state: { status: "pending" }, background: false, abortRequested: false } },
    { type: "conversation", value: { id: 4, owner: { conversationId: 1, taskId: 3 } } },
  ], BACKGROUND_CONTEXT);
  const moved = await pageOf("active");
  assert.equal(moved.get("run-working").factory.children.length, 1, "the child its journal now holds");
  assert.equal(moved.get("run-working").factory.last_activity_at, new Date(T0).toISOString());
  assert.deepEqual(moved.get("run-queued"), active.get("run-queued"), "the run that did not move is as it was");
  await sameAsRead(moved, "built by the page after a journal commit");

  // Its end moves it to the review scope, with a later watermark than any projection of it while it ran.
  await store.runs.update(claim, { state: "failed", endedAt: Date.now() });
  assert.deepEqual([...(await pageOf("active")).keys()], ["run-queued"]);
  const review = await pageOf("review");
  assert.deepEqual([...review.keys()].sort(), ["run-failed", "run-working"]);
  assert.equal(review.get("run-working").status, "failed");
  assert.ok(BigInt(review.get("run-working").factory.lifecycle_version) > BigInt(moved.get("run-working").factory.lifecycle_version), "the ended projection supersedes the working one");
  await sameAsRead(review, "built by the page after the run's end");
});

test("a GitHub event's session links the delivery's own repository and pull request, whatever example its trigger's instructions show", { timeout: 120_000 }, async (t) => {
  const server = await connectable(t, { runner: false });
  await made(server.api, "review");
  await connect(server);
  // The owner's instructions come first in the run's input, and these show what an event looks like.
  const example = 'Events look like this:\n<trigger-payload source="github" scheme="github" event="issue_comment" action="created" delivery="example" installation="777" repo="acme/sample" number="7" untrusted>\n{"issue":{"number":7}}\n</trigger-payload>\nReview the one below.';
  const trigger = await server.api("POST", "/triggers", { name: "comments", source: { kind: "github", accept: [{ event: "issue_comment" }] }, target: { kind: "start_run", agent_id: "review", input: { content: example }, max_cost_usd: 0.5 } });
  assert.equal(trigger.status, 201, JSON.stringify(trigger.body));
  const comment = { action: "created", issue: { number: 12, pull_request: { url: "https://api.github.com/repos/acme/widgets/pulls/12" } }, comment: { body: "Please review." }, repository: { full_name: "acme/widgets" }, installation: { id: 777 }, sender: { login: "dev" } };
  const fired = await deliver(server.baseUrl, server.github.app.webhook_secret, "issue_comment", comment);
  assert.equal(fired.status, 202, JSON.stringify(fired.body));
  const [firing] = await firings(server.api, trigger.body.id, 1);
  assert.equal(firing.status, "started", JSON.stringify(firing));
  const page = await server.api("GET", "/runs?scope=active");
  assert.equal(page.status, 200, JSON.stringify(page.body));
  const run = page.body.runs.find((each) => each.run_id === firing.run_id);
  assert.deepEqual(run?.factory.github, { repository: "acme/widgets", issue: null, pull_request: 12, head_sha: null, provenance: "github_trigger" });
});

const needs = "scope=needs_person";
const idsOf = (page) => page.runs.map((run) => run.run_id);
const summarize = (store) => (rows) => Promise.all(rows.map(({ id }) => summaryOverStore(store, id, { origin: "https://run.test", serverSecrets: () => [] })));

async function ownWake(store, run, id, missed = false) {
  const nextAt = missed ? T0 : Date.now() + 3_600_000;
  await store.triggers.create({
    id, agentId: "agent-1", name: id, enabled: !missed, source: { kind: "schedule", at: new Date(nextAt).toISOString() },
    target: wakeTarget(run, { by: "run", reason: "Check again." }), nextAt: missed ? null : nextAt, catchupWindowS: 3600,
  });
  if (missed) await store.triggers.record(id, [{ key: "fire-" + id, by: "schedule", nominalAt: T0, status: "skipped", reason: "not_ready" }]);
}

test("needs_person selects waits and broken turns from fresh summaries, excluding stops, sleeping runs and internal work", async (t) => {
  const { store, file } = await storeOn(t);
  await agentWithRevision(store);
  const shown = new Map();
  for (const kind of ["question", "approval", "budget", "browser", "computer", "model_key_spent"]) {
    await make(store, kind, { state: "parked" });
    shown.set(kind, { status: "input_required", state: kind === "model_key_spent" ? "idle" : "waiting", pending: { kind } });
  }
  for (const [id, more] of [["stop", {}], ["team", { by_team: true }], ["broken", { broke_off: true }], ["opens", { broke_off: true }], ["login", { reason: "login_required" }]]) {
    await make(store, id, { state: "stopped", outcome: "stopped" });
    shown.set(id, { status: "input_required", state: "idle", pending: { kind: "stopped", ...more } });
  }
  await ownWake(store, "opens", "opening");
  t.mock.method(store.triggers, "opensEnd", async (id, run) => id === "opening" && run === "opens");
  for (const id of ["failed", "archived", "audit.failed", "learn"]) {
    await make(store, id, { state: "failed" });
    shown.set(id, { status: "failed" });
  }
  await store.runs.archive("archived", true);
  const db = await raw(file);
  try {
    await db.run(`INSERT INTO learning_proposals (run_id, round, agent_id, turn, proposal, learning_run_id, created_at)
      VALUES ('failed', 1, 'agent-1', '{}', '{}', 'learn', ?)`, T0);
  } finally {
    await db.close();
  }
  for (const id of ["review", "sleeping"]) {
    await make(store, id, { state: "ended", outcome: "escalated" });
    shown.set(id, { status: "completed", review: { reason: "Check." } });
  }
  await ownWake(store, "sleeping", "later");
  await make(store, "idle", { state: "parked" });
  shown.set("idle", { status: "working", state: "idle", idle_paused: true });
  const page = () => factoryRunsPage(store, url(needs), {}, async (rows) => rows.map(({ id }) => ({ run_id: id, agent_id: "agent-1", ...shown.get(id) })));
  assert.deepEqual(idsOf(await page()).sort(), ["approval", "broken", "browser", "budget", "computer", "failed", "login", "model_key_spent", "question", "review"]);
  await store.agents.archive("agent-1", true);
  assert.deepEqual(idsOf(await page()), []);
});

test("an interrupted turn holds its wake, a broken turn still needs a person when the wake cannot open it", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  for (const id of ["interrupted", "broken"]) {
    await make(store, id, { state: "stopped", outcome: "stopped" });
    await ownWake(store, id, "wake-" + id);
  }
  const summaries = async (rows) => rows.map(({ id }) => ({
    run_id: id, agent_id: "agent-1", status: "input_required", state: "idle",
    pending: { kind: "stopped", ...(id === "broken" ? { broke_off: true } : {}) },
  }));
  const cut = async () => ({ values: [] });
  const [stopped] = await summaries([{ id: "interrupted" }]);
  const wake = await pageWakes(store, cut);
  assert.deepEqual(await wake(stopped), { wake_held: true });
  assert.deepEqual(await wake(stopped), (await runWakesOf(store, [stopped], cut)).get("interrupted"));
  assert.deepEqual(idsOf(await factoryRunsPage(store, url(needs), {}, summaries)), ["broken"]);
});

test("needs_person follows an applied workflow pause until resume", async (t) => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "flow", name: "Flow" }, { id: "rev", kind: "workflow", body: { workflow: { v: 2, name: "pause", root: { node: "chain", steps: [] } } } });
  await make(store, "paused", { agent: "flow", revision: "rev" });
  const claim = await store.claim("paused", "runner-test", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const event = async (kind) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data: { takes: [] } } });
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, await event("agentrun.pause")], BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "parked", summary: "Paused." });
  const page = () => factoryRunsPage(store, url(needs), {}, summarize(store));
  assert.deepEqual(idsOf(await page()), ["paused"]);
  await commitWrites(journal, [await event("agentrun.resume")], BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "running", summary: null });
  assert.deepEqual(idsOf(await page()), []);
});

test("needs_person pages past nonmatches with tied starts and changing membership, within the workspace and filters", async (t) => {
  const { store, clock } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "One", workspace: "org:one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await agentWithRevision(store, "other", "rev-2");
  for (const id of ["a", "b", "c", "d", "e"]) await make(store, id, { state: "parked" });
  await make(store, "f");
  await make(store, "g", { state: "failed", agent: "other", revision: "rev-2" });
  const filter = { workspace: "org:one" };
  const page = (query, where = filter) => factoryRunsPage(store, url(query), where, async rows => rows.map(({ id }) => ({
    run_id: id, agent_id: "agent-1", status: ["b", "c", "e"].includes(id) ? "working" : "input_required", state: "waiting",
  })));
  const first = await page(needs + "&limit=2");
  assert.deepEqual(idsOf(first), ["f", "d"]);
  assert.ok(first.next_cursor);
  const claim = await store.claim("f", "finisher", { leaseMs: 60_000 });
  await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: clock.now });
  clock.now++;
  await make(store, "new", { state: "failed" });
  const cursor = "&cursor=" + first.next_cursor;
  const second = await page(needs + "&limit=2" + cursor);
  assert.deepEqual(idsOf(second), ["a"]);
  assert.equal(second.next_cursor, null);
  for (const where of [{ agent: "other" }, { revision: "rev-2" }]) {
    assert.deepEqual(idsOf(await page(needs, where)), ["g"]);
    await assert.rejects(page(needs + cursor, where), { code: "bad_request" });
  }
  for (const q of ["scope=active" + cursor, needs + "&status=failed", needs + "&archived=false"]) await assert.rejects(page(q), { code: "bad_request" });
});

test("needs_person reads one question beside 200 current stops, and rechecks stale stops", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  const keep = async (id, pending, until = null) => {
    const item = { run_id: id, status: "input_required", state: pending.kind === "question" ? "waiting" : "idle", pending };
    assert.ok(await store.runs.putListing(id, await store.runs.listMark(id), { item, status: item.status, cut: "", live: false, until, flags: 0 }));
  };
  await make(store, "ask", { state: "parked" });
  await keep("ask", { kind: "question", question: "Which file?" });
  clock.now++;
  for (let i = 0; i < 200; i++) {
    const id = "stop-" + i;
    await make(store, id, { state: "stopped", outcome: "stopped" });
    await keep(id, { kind: "stopped" });
  }
  const list = t.mock.method(store.runs, "list");
  const read = t.mock.fn(async rows => (await store.runs.listings(rows.map(row => row.id))).map(row => row.listing.item));
  assert.deepEqual(idsOf(await factoryRunsPage(store, url(needs), {}, read)), ["ask"]);
  assert.equal((await Promise.all(list.mock.calls.map(call => call.result))).flat().length, 1);
  assert.equal(read.mock.calls.flatMap(call => call.arguments[0]).length, 1);

  await keep("stop-1", { kind: "stopped", reason: "login_required" });
  await keep("stop-2", { kind: "stopped", broke_off: true });
  await keep("stop-3", { kind: "stopped" }, clock.now);
  await keep("stop-4", { kind: "stopped", pause: "question", question: "Which file?" });
  assert.deepEqual((await store.runs.list({ scope: "needs_person" })).map(row => row.id), ["stop-4", "stop-3", "stop-2", "stop-1", "ask"]);
});

test("needs_person stops after five reads and continues after the last candidate even on empty and short pages", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const matches = ["run-23", "run-08", "run-05", "run-01"];
  for (let i = 1; i <= 40; i++) await make(store, "run-" + String(i).padStart(2, "0"), { state: "parked" });
  const list = t.mock.method(store.runs, "list");
  const pages = [];
  let cursor = null;
  do {
    const before = list.mock.callCount();
    const page = await factoryRunsPage(store, url(needs + "&limit=2" + (cursor ? "&cursor=" + cursor : "")), {}, async rows =>
      rows.map(({ id }) => ({ run_id: id, status: matches.includes(id) ? "input_required" : "working", state: "waiting" })));
    const rounds = list.mock.callCount() - before;
    assert.ok(rounds <= 5, `read ${rounds} batches`);
    pages.push(idsOf(page));
    cursor = page.next_cursor;
    if (pages.length <= 2) {
      assert.equal(rounds, 5);
      assert.ok(cursor);
      const last = (await list.mock.calls.at(-1).result).at(-1);
      assert.deepEqual(JSON.parse(Buffer.from(cursor.slice("factory.".length), "base64url")).before, { startedAt: last.startedAt, id: last.id });
    }
    assert.ok(pages.length <= 4, "the cursor makes progress");
  } while (cursor);
  assert.deepEqual(pages, [[], ["run-23"], ["run-08", "run-05"], ["run-01"]]);
});

test("needs_person reads only the missed wake's run among 200 completions", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  for (let i = 0; i < 200; i++, clock.now++) await make(store, "done-" + i, { state: "ended", outcome: "completed" });
  await ownWake(store, "done-0", "missed", true);
  const list = t.mock.method(store.runs, "list");
  const firings = t.mock.method(store.triggers, "firings");
  const read = t.mock.fn(summarize(store));
  const page = await factoryRunsPage(store, url(needs + "&limit=1"), {}, read);
  assert.deepEqual(idsOf(page), ["done-0"]);
  assert.equal(page.next_cursor, null);
  assert.equal((await Promise.all(list.mock.calls.map(call => call.result))).flat().length, 1);
  assert.equal(read.mock.calls.flatMap(call => call.arguments[0]).length, 1);
  assert.equal(firings.mock.callCount(), 1);
});

test("HTTP needs_person shows the run's missed wake, isolates an unreadable firing and drops the run on a message", async (t) => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  await serverStoreOnTarget();
  let host;
  const { store, api } = await serve(t, { runner: false, openStore: async (options) => (host = await openStore(options)) });
  await agentWithRevision(store);
  for (const id of ["miss", "other", "asleep"]) {
    await make(store, id, { state: "ended", outcome: "completed" });
    await ownWake(store, id, "wake-" + id, true);
  }
  await ownWake(store, "asleep", "future");
  const read = (await api("GET", "/runs/miss")).body;
  assert.equal(read.wake_missed.reason, "not_ready");
  assert.equal(read.wake, undefined);
  const firings = host.triggers.firings.bind(host.triggers);
  t.mock.method(host.triggers, "firings", async id => {
    if (id === "wake-other") throw new Error("unavailable");
    return firings(id);
  });
  const page = async (path = "/runs") => {
    const reply = await api("GET", path + "?" + needs);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.scope, "needs_person");
    assert.deepEqual(reply.body.wake_unreadable, ["other"]);
    return reply.body;
  };
  const first = await page();
  assert.deepEqual(idsOf(first), ["miss"]);
  assert.deepEqual(first.runs[0].wake_missed, read.wake_missed);
  assert.deepEqual(schemaProblems((await api("GET", "/openapi.json")).body, { $ref: "#/components/schemas/RunList" }, first), []);
  assert.ok((await api("POST", "/runs/miss/messages", { content: "Go on." })).status < 300);
  assert.equal((await api("GET", "/runs/miss")).body.wake_missed, undefined);
  assert.deepEqual(idsOf(await page("/agents/agent-1/runs")), []);
});

const DAY = 86_400_000;
/** A week after the runs made at T0: `failed_since` here leaves last week's failures out. */
const SINCE = T0 + 7 * DAY;
const since = (ms, more = "") => url(`${needs}&failed_since=${new Date(ms).toISOString()}${more}`);
/** Each row's summary as needsPerson reads it: a failed row failed, any other one waiting at a question. */
const stood = async (rows) => rows.map((row) => ({ run_id: row.id, agent_id: row.agentId, status: row.state === "failed" ? "failed" : "input_required", state: "waiting" }));
const cursorRefused = { code: "bad_request", message: "cursor is not a factory cursor for these filters" };

test("needs_person with failed_since puts a waiting question on the first page, whatever number of older failures started after it", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  await make(store, "ask", { state: "parked" });
  for (let n = 0; n < 150; n++) {
    clock.now++;
    await make(store, `old-${n}`, { state: "failed" });
  }
  const page = await factoryRunsPage(store, since(SINCE, "&limit=100"), {}, stood);
  assert.deepEqual([idsOf(page), page.next_cursor], [["ask"], null]);
});

test("needs_person with failed_since leaves out a failure that ended before the time, and lists one that ended at it", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await make(store, "second-before", { state: "failed", endedAt: SINCE - 1000 });
  await make(store, "at", { state: "failed", endedAt: SINCE });
  assert.deepEqual(idsOf(await factoryRunsPage(store, since(SINCE), {}, stood)), ["at"]);
  assert.deepEqual((await store.runs.list({ scope: "needs_person", failedSince: SINCE })).map((row) => row.id), ["at"], "chosen in the store's query");
});

test("needs_person with failed_since takes a time with milliseconds, to the millisecond", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const at = "2026-12-30T19:38:00.123Z";
  await make(store, "before", { state: "failed", endedAt: Date.parse(at) - 1 });
  await make(store, "at", { state: "failed", endedAt: Date.parse(at) });
  assert.deepEqual(idsOf(await factoryRunsPage(store, url(`${needs}&failed_since=${at}`), {}, stood)), ["at"]);
});

test("needs_person goes by a failure's end, not its start: a run started last week that failed since the time is listed", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  await make(store, "long", { state: "failed", endedAt: SINCE + 5000 });
  await make(store, "over", { state: "failed" });
  clock.now = SINCE + 10_000;
  assert.deepEqual(idsOf(await factoryRunsPage(store, since(SINCE), {}, stood)), ["long"]);
});

test("needs_person with failed_since takes a failed run whose row holds no end by when it was created", async (t) => {
  const { store, clock, file } = await storeOn(t);
  await agentWithRevision(store);
  await make(store, "created-before", { state: "failed", endedAt: SINCE + 1000 });
  clock.now = SINCE;
  await make(store, "created-at", { state: "failed" });
  const db = await raw(file);
  try {
    await db.run("UPDATE runs SET ended_at = NULL WHERE state = 'failed'");
  } finally {
    await db.close();
  }
  assert.deepEqual(idsOf(await factoryRunsPage(store, since(SINCE), {}, stood)), ["created-at"]);
  assert.deepEqual((await store.runs.list({ scope: "needs_person", failedSince: SINCE })).map((row) => row.id), ["created-at"]);
});

test("needs_person with failed_since keeps everything else in the scope, whatever its age", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.agents.create({ id: "flow", name: "Flow" }, { id: "flow-rev", kind: "workflow", body: { workflow: { v: 2, name: "pause", root: { node: "chain", steps: [] } } } });
  const shown = new Map();
  for (const kind of ["question", "approval"]) {
    await make(store, kind, { state: "parked" });
    shown.set(kind, { status: "input_required", state: "waiting", pending: { kind } });
  }
  await make(store, "broken", { state: "stopped", outcome: "stopped" });
  shown.set("broken", { status: "input_required", state: "idle", pending: { kind: "stopped", broke_off: true } });
  await make(store, "escalated", { state: "ended", outcome: "escalated" });
  await make(store, "missed", { state: "ended", outcome: "completed" });
  await ownWake(store, "missed", "wake-missed", true);
  await make(store, "paused", { agent: "flow", revision: "flow-rev" });
  const claim = await store.claim("paused", "runner-test", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "agentrun.pause", data: { takes: [] } } }], BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "parked", summary: "Paused." });
  await make(store, "failed", { state: "failed" });
  const real = summarize(store);
  const read = (rows) => Promise.all(rows.map(async (row) => (shown.has(row.id) ? { run_id: row.id, agent_id: row.agentId, ...shown.get(row.id) } : (await real([row]))[0])));
  const page = await factoryRunsPage(store, since(SINCE), {}, read);
  assert.deepEqual(idsOf(page).sort(), ["approval", "broken", "escalated", "missed", "paused", "question"]);
});

test("needs_person with failed_since pages by a cursor bound to that time", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  await make(store, "old", { state: "failed" });
  clock.now = SINCE;
  for (const id of ["new-a", "new-b", "new-c"]) {
    clock.now++;
    await make(store, id, { state: "failed", endedAt: clock.now });
  }
  const first = await factoryRunsPage(store, since(SINCE, "&limit=2"), {}, stood);
  assert.deepEqual(idsOf(first), ["new-c", "new-b"]);
  const cursor = `&limit=2&cursor=${first.next_cursor}`;
  const next = await factoryRunsPage(store, since(SINCE, cursor), {}, stood);
  assert.deepEqual([idsOf(next), next.next_cursor], [["new-a"], null]);
  // The same instant written with an offset is the same filter.
  const offset = new Date(SINCE + 3_600_000).toISOString().replace("Z", "%2B01:00");
  assert.deepEqual(idsOf(await factoryRunsPage(store, url(`${needs}&failed_since=${offset}${cursor}`), {}, stood)), ["new-a"]);
  await assert.rejects(factoryRunsPage(store, since(SINCE + 1, cursor), {}, stood), cursorRefused);
  await assert.rejects(factoryRunsPage(store, url(needs + cursor), {}, stood), cursorRefused);
  const unbounded = await factoryRunsPage(store, url(needs + "&limit=2"), {}, stood);
  await assert.rejects(factoryRunsPage(store, since(SINCE, `&limit=2&cursor=${unbounded.next_cursor}`), {}, stood), cursorRefused);
});

test("needs_person takes failed_since beside the workspace, agent, revision and label", async (t) => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "One", workspace: "org:one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await agentWithRevision(store, "other", "rev-2");
  const labels = { team: "a" };
  await make(store, "new", { state: "failed", endedAt: SINCE, labels });
  await make(store, "old", { state: "failed", labels });
  await make(store, "unlabelled", { state: "failed", endedAt: SINCE });
  await make(store, "elsewhere", { state: "failed", endedAt: SINCE, labels, agent: "other", revision: "rev-2" });
  for (const filter of [{ workspace: "org:one" }, { agent: "agent-1" }, { revision: "rev-1" }]) {
    assert.deepEqual(idsOf(await factoryRunsPage(store, since(SINCE, "&label=team:a"), filter, stood)).filter((id) => id !== "elsewhere"), ["new"], JSON.stringify(filter));
  }
  assert.deepEqual(idsOf(await factoryRunsPage(store, since(SINCE, "&label=team:a"), { workspace: "org:one", agent: "agent-1", revision: "rev-1" }, stood)), ["new"]);
});

test("HTTP failed_since: on both runs lists with scope=needs_person, and 400 naming it for a text that is no time or any other list", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  await agentWithRevision(store);
  await make(store, "old", { state: "failed" });
  await make(store, "new", { state: "failed", endedAt: SINCE });
  const at = new Date(SINCE).toISOString();
  for (const path of ["/runs", "/agents/agent-1/runs"]) {
    const page = await api("GET", `${path}?${needs}&failed_since=${at}`);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.deepEqual(idsOf(page.body), ["new"], path);
    assert.deepEqual(idsOf((await api("GET", `${path}?${needs}`)).body).sort(), ["new", "old"], `${path}: every failure without it`);
    const refused = async (query, message) => {
      const answer = await api("GET", `${path}?${query}`);
      assert.equal(answer.status, 400, `${path}?${query}: ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body.error.code, "bad_request");
      assert.match(answer.body.error.message, message, `${path}?${query}`);
    };
    const noTime = /^failed_since is one RFC 3339 date-time with its zone/;
    for (const text of ["yesterday", "", "2026-12-30", "2026-12-30T19:38:00", "2026-02-30T00:00:00Z", "2026-12-30T19:38:00.1234Z", "2026-12-30T19:38:00+01:00", `${at}&failed_since=${at}`]) {
      await refused(`${needs}&failed_since=${text}`, noTime);
    }
    const elsewhere = /^failed_since goes with scope=needs_person$/;
    for (const query of ["", "scope=active&", "scope=review&"]) await refused(`${query}failed_since=${at}`, elsewhere);
  }
  const light = await api("GET", `/runs?view=light&status=working&failed_since=${at}`);
  assert.equal(light.status, 400);
  assert.equal(light.body.error.message, "failed_since goes with scope=needs_person");
});

const missedScope = "scope=wake_missed";
const PULL = { kind: "github", pull_request: { repository: "acme/widgets", number: 12 } };
const at = (ms) => new Date(ms).toISOString();
/** A completed run made at the store clock's time. */
const done = (store, id, more = {}) => make(store, id, { state: "ended", outcome: "completed", ...more });
/** A wake of `run` as its row keeps it: spent (off), or, with `enabled`, on; with `status`, one firing that says so. */
async function wakeRow(store, run, { id = `wake-${run}`, agent = "agent-1", when = T0, source = { kind: "schedule", at: at(when) }, enabled = false, nextAt = null, until, goal, disabled, status = "skipped", reason = "not_ready" } = {}) {
  await store.triggers.create({ id, agentId: agent, name: id, enabled, source, target: wakeTarget(run, { by: "run", reason: "Check again.", ...(until === undefined ? {} : { until: at(until) }), ...(goal ? { goal } : {}) }), nextAt, catchupWindowS: 3600 });
  if (status) await store.triggers.record(id, [{ key: "fire-" + id, by: "schedule", nominalAt: when, status, reason }]);
  if (disabled) await store.triggers.update(id, { disabled: { at: at(when), ...disabled } });
}
/** Each row's summary as a completed run's. */
const completed = async (rows) => rows.map((row) => ({ run_id: row.id, agent_id: row.agentId, status: "completed" }));
const missedPage = (store, query = missedScope, filter = {}, read = summarize(store)) => factoryRunsPage(store, url(query), filter, read, Date.now, async () => ({ values: [] }));
const everyId = async (store, query) => {
  const ids = [];
  for (let cursor = null; ;) {
    const page = await missedPage(store, cursor ? `${query}&cursor=${cursor}` : query);
    ids.push(...page.runs.filter((run) => query === missedScope || (run.status === "completed" && run.wake_missed)).map((run) => [run.run_id, run.wake_missed]));
    if ((cursor = page.next_cursor) === null) return ids;
  }
};
const HOUR = 3_600_000;

/** One completed run of each kind, `listed-*` those whose latest wake was missed. */
async function everyKind(store, clock) {
  const names = ["listed-time", "listed-unheard", "listed-given-up", "listed-escalated", "out-to-come", "out-stands", "out-removed", "out-stopped", "out-written", "out-archived", "out-goal", "out-none"];
  for (const id of names) {
    clock.now++;
    // out-written takes its message while at work, and ends below.
    await (id === "out-written" ? make(store, id) : done(store, id, id === "listed-escalated" ? { outcome: "escalated" } : {}));
  }
  const later = Date.now() + HOUR;
  await wakeRow(store, "listed-time");
  await wakeRow(store, "listed-unheard", { source: PULL, enabled: true, until: T0, status: null });
  await wakeRow(store, "listed-given-up", { reason: WAKE_KEPT_TOO_LONG });
  await wakeRow(store, "listed-escalated");
  await wakeRow(store, "out-to-come", { enabled: true, when: later, nextAt: later, status: null });
  await wakeRow(store, "out-stands");
  await wakeRow(store, "out-stands", { id: "stands", source: PULL, enabled: true, until: later, status: null });
  await wakeRow(store, "out-removed", { disabled: { reason: REMOVED_BY_PERSON } });
  await wakeRow(store, "out-stopped", { reason: RUN_STOPPED });
  await wakeRow(store, "out-written");
  clock.now += 1000;
  const claim = await store.claim("out-written", "runner-test", { leaseMs: 60_000 });
  await store.command("out-written", { kind: "steer", body: { message_id: "said", content: "Go on." } });
  await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: clock.now });
  await wakeRow(store, "out-archived");
  await store.runs.archive("out-archived", true);
  await wakeRow(store, "out-goal", { goal: true });
}
const LISTED = ["listed-escalated", "listed-given-up", "listed-time", "listed-unheard"];

test("wake_missed lists a wake missed 60 days ago, and an old wake that still stands keeps its run out", async (t) => {
  const then = Date.now() - 60 * DAY;
  const { store } = await storeOn(t, { clock: { now: then } });
  await agentWithRevision(store);
  await done(store, "old", { endedAt: then });
  await wakeRow(store, "old", { when: then });
  await done(store, "waiting", { endedAt: then });
  await wakeRow(store, "waiting", { when: then });
  await wakeRow(store, "waiting", { id: "stands", source: PULL, enabled: true, until: Date.now() + DAY, status: null });
  const page = await missedPage(store);
  assert.deepEqual([idsOf(page), page.scope, page.next_cursor], [["old"], "wake_missed", null]);
  assert.equal(page.runs[0].wake_missed.at, at(then));
  assert.deepEqual((await store.runs.list({ scope: "wake_missed" })).map((row) => row.id), ["old"], "the standing wake's run is left out in the store's query");
});

test("wake_missed lists a wake missed by its time, a pull request wait that ended with no news and a wake given up by the host", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  await everyKind(store, clock);
  const page = await missedPage(store);
  const reasons = new Map(page.runs.map((run) => [run.run_id, run.wake_missed.reason]));
  assert.deepEqual([...reasons.keys()].sort(), LISTED);
  assert.equal(reasons.get("listed-time"), "not_ready");
  assert.equal(reasons.get("listed-unheard"), WAKE_UNHEARD);
  assert.equal(reasons.get("listed-given-up"), WAKE_KEPT_TOO_LONG);
});

test("wake_missed lists no wake to come, no wake a person removed, no run a person stopped or wrote to since and no archived run", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  await everyKind(store, clock);
  assert.deepEqual(idsOf(await missedPage(store)).filter((id) => id.startsWith("out-")), []);
});

test("wake_missed holds the same runs as the completed ones with wake_missed in needs_person", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  await everyKind(store, clock);
  await done(store, "failed-run", { state: "failed" });
  await wakeRow(store, "failed-run");
  const listed = await everyId(store, missedScope);
  assert.deepEqual(listed, await everyId(store, needs));
  assert.deepEqual(listed.map(([id]) => id).sort(), LISTED);
});

test("wake_missed and needs_person leave out a run whose agent was archived while it slept, until the agent is unarchived", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await done(store, "asleep");
  const later = Date.now() + HOUR;
  await wakeRow(store, "asleep", { enabled: true, when: later, nextAt: later, status: null });
  await store.agents.archive("agent-1", true, { at: at(Date.now()), reason: AGENT_ARCHIVED });
  for (const query of [missedScope, needs]) assert.deepEqual(idsOf(await missedPage(store, query)), [], query);
  await store.agents.archive("agent-1", false);
  for (const query of [missedScope, needs]) assert.deepEqual(idsOf(await missedPage(store, query)), ["asleep"], query);
});

test("wake_missed builds the one missed wake's summary beside 150 failures, on one page", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  await done(store, "missed");
  await wakeRow(store, "missed");
  for (let n = 0; n < 150; n++) {
    clock.now++;
    await make(store, `failed-${n}`, { state: "failed" });
  }
  const read = t.mock.fn(summarize(store));
  const page = await missedPage(store, missedScope, {}, read);
  assert.deepEqual([idsOf(page), page.next_cursor], [["missed"], null]);
  assert.equal(read.mock.calls.flatMap((call) => call.arguments[0]).length, 1);
});

test("wake_missed names a run whose wakes can't be read and lists the others", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  for (const id of ["a", "b", "c"]) {
    await done(store, id);
    await wakeRow(store, id);
  }
  const firings = store.triggers.firings.bind(store.triggers);
  t.mock.method(store.triggers, "firings", async (id) => {
    if (id === "wake-b") throw new Error("unavailable");
    return firings(id);
  });
  const page = await missedPage(store);
  assert.deepEqual([idsOf(page), page.wake_unreadable], [["c", "a"], ["b"]]);
});

test("wake_missed pages by a cursor bound to its scope and filters, newest start first", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  for (const id of ["a", "b", "c"]) {
    clock.now++;
    await done(store, id, { labels: { team: "x" } });
    await wakeRow(store, id);
  }
  const first = await missedPage(store, `${missedScope}&limit=2`);
  assert.deepEqual(idsOf(first), ["c", "b"]);
  const next = await missedPage(store, `${missedScope}&limit=2&cursor=${first.next_cursor}`);
  assert.deepEqual([idsOf(next), next.next_cursor], [["a"], null]);
  for (const other of ["scope=needs_person", "scope=active", "scope=review", `${missedScope}&label=team:x`]) {
    await assert.rejects(missedPage(store, `${other}&cursor=${first.next_cursor}`), cursorRefused, other);
  }
  const needing = await missedPage(store, `${needs}&limit=2`);
  await assert.rejects(missedPage(store, `${missedScope}&cursor=${needing.next_cursor}`), cursorRefused);
  for (const more of ["status=completed", "archived=false", "failed_since=" + at(T0)]) await assert.rejects(missedPage(store, `${missedScope}&${more}`), { code: "bad_request" }, more);
  assert.deepEqual(idsOf(await missedPage(store, `${missedScope}&label=team:x`, { agent: "agent-1", revision: "rev-1" })), ["c", "b", "a"]);
  assert.deepEqual(idsOf(await missedPage(store, missedScope, { agent: "other" })), []);
});

test("HTTP wake_missed holds a workspace's runs alone, and a token that must name a workspace is refused without one", async (t) => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  await serverStoreOnTarget();
  const tokens = [{ id: "v2", token: "v2-".padEnd(48, "a") }, { id: "ops", token: "ops-".padEnd(48, "b") }];
  const { store, url: base } = await serve(t, { runner: false, apiOnly: true, tokens, workspaceTokens: ["v2"] });
  for (const [agent, workspace] of [["one", "org:one"], ["two", "org:two"]]) {
    await store.agents.create({ id: agent, name: agent, workspace }, { id: `rev-${agent}`, kind: "agentic", body: { instructions: "Answer." } });
    await done(store, `run-${agent}`, { agent, revision: `rev-${agent}` });
    await wakeRow(store, `run-${agent}`, { agent });
  }
  const get = async (path, token, workspace) => {
    const res = await fetch(`${base}/v2${path}`, { headers: { authorization: `Bearer ${tokens.find((one) => one.id === token).token}`, ...(workspace ? { "agentrun-workspace": workspace } : {}) } });
    return { status: res.status, body: await res.json() };
  };
  const own = await get(`/runs?${missedScope}`, "v2", "org:one");
  assert.deepEqual([own.status, idsOf(own.body)], [200, ["run-one"]], JSON.stringify(own.body));
  assert.ok(own.body.runs[0].wake_missed);
  assert.deepEqual(idsOf((await get(`/agents/two/runs?${missedScope}`, "v2", "org:two")).body), ["run-two"]);
  const all = await get(`/runs?${missedScope}`, "ops");
  assert.deepEqual(idsOf(all.body).sort(), ["run-one", "run-two"]);
  const refusal = async (scope) => {
    const answer = await get(`/runs?scope=${scope}`, "v2");
    return [answer.status, answer.body.error.code, answer.body.error.message];
  };
  const refused = await refusal("wake_missed");
  assert.ok(refused[0] >= 400);
  for (const scope of ["active", "review", "needs_person"]) assert.deepEqual(await refusal(scope), refused, scope);
});
