// A run goes on with another version of its agent by one message between two turns (MessageCreate `revision`,
// run-revision-move.ts): the same run, conversation and folder, and from that turn on the new instructions, tools and model.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { givePlace } from "../dist/given-place.js";
import { openRunLaunch, openStore } from "../dist/store/index.js";
import { sealRunLaunch } from "../dist/store/seal.js";
import { RevisionMovedOn } from "../dist/store/store.js";
import { WAKE_WORDS } from "../dist/run-wakes.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { agent, asOwner, follow, serve, withEnv } from "./support.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { storeOn } from "./store-helpers.mjs";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { fakeClock, hookServer, until } from "./trigger-support.mjs";

const FAUX = new URL("./fixtures/faux-told.mjs", import.meta.url).pathname;
const HOOK = () => ({ url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() });

async function server(t, options = {}) {
  await serverStoreOnTarget();
  const at = await serve(t, { faux: FAUX, harnessTable: fauxTable(FAUX), launchHook: HOOK(), ...options });
  const { api, store } = at;
  /** Saves the next version of agent `id` and answers its revision's id. */
  const edit = async (id, change) => {
    const { version: _version, ...definition } = (await api("GET", `/agents/${id}`)).body.definition;
    const saved = await api("PUT", `/agents/${id}/definition`, { definition: { ...definition, ...change } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    return (await api("GET", `/agents/${id}`)).body.revision;
  };
  const start = async (id, more = {}) => {
    const run = await api("POST", `/agents/${id}/runs`, { input: { content: "Write heron." }, max_cost_usd: 1, ...more });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    return run.body.run_id;
  };
  const send = (run, body, headers) => api("POST", `/runs/${run}/messages`, body, headers);
  /** What the run's agent was told in its turn `n`, once that turn is over. */
  const toldIn = async (run, n) => {
    const lines = (rows) => rows.map((row) => row.text ?? row.summary ?? "").filter((text) => text.startsWith('{"version"'));
    const { rows } = await follow(api, run, ["completed"], { deadlineMs: 90_000, done: (all) => new Set(all.filter((row) => (row.text ?? row.summary ?? "").startsWith('{"version"')).map((row) => row.id)).size >= n });
    return JSON.parse(lines(rows).at(-1));
  };
  /** The refusal of `body`, after which the run is as it was: its row, its launch and its messages. */
  const refused = async (run, body, by = api) => {
    const now = async () => JSON.stringify([await store.runs.get(run), await store.runs.launch(run), await store.commands(run, 0)]);
    const before = await now();
    const { status, body: said } = await by("POST", `/runs/${run}/messages`, body);
    assert.ok(status >= 400, JSON.stringify(said));
    assert.equal(await now(), before, "nothing was written");
    return [status, said.error.code, said.error.details?.reason ?? said.error.fields?.[0]?.field, said.error.details?.kind].filter((one) => one !== undefined);
  };
  return { ...at, edit, start, send, toldIn, refused };
}
/** An edit that takes two tools of V1 away: one left out, and one every agent has by default denied. */
const FEWER = { tools: ["read"], tool_settings: { web_fetch: { permission: "deny" } } };
const V1 = { instructions: "Version one.", tools: ["write", "read", "web_fetch"], model: "anthropic/claude-sonnet-5-5" };

test("on pi a message moves a run to the version it names: the same talk and folder, the new instructions, a tool taken away is gone", { timeout: 180_000 }, async (t) => {
  const { api, edit, start, send, toldIn, store } = await server(t);
  assert.equal((await api("POST", "/agents", agent("mover", V1))).status, 201);
  const run = await start("mover");
  assert.deepEqual(await toldIn(run, 1), { version: "one", changed: false, tools: ["read", "web_fetch", "write"], heard: 1, read: (await toldIn(run, 1)).read });
  const from = (await store.runs.get(run)).revisionId;
  const to = await edit("mover", { instructions: "Version two.", ...FEWER });
  // Without the field a run stays on the version it was started on, whatever its agent is by now.
  assert.equal((await send(run, { content: "Read it." })).status, 202);
  const stayed = await toldIn(run, 2);
  assert.deepEqual([stayed.version, stayed.tools, stayed.changed], ["one", ["read", "web_fetch", "write"], false]);
  const sent = await send(run, { content: "Read it.", revision: to }, { "idempotency-key": "move-1" });
  assert.deepEqual([sent.status, sent.body.run_id, sent.body.mode, sent.body.agent_version], [202, run, "follow_up", 2], JSON.stringify(sent.body));
  const moved = await toldIn(run, 3);
  assert.deepEqual([moved.version, moved.tools, moved.changed, moved.heard], ["two", ["read"], true, 3]);
  assert.ok(moved.read.includes("heron"), `the file its first turn wrote: ${moved.read}`);
  const view = (await api("GET", `/runs/${run}`)).body;
  assert.deepEqual([view.run_id, view.revision, view.agent_version, view.cost.cap_usd], [run, to, 2, 1]);
  assert.deepEqual(view.revision_moves.map((one) => [one.from, one.to, one.message_id]), [[from, to, sent.body.message_id]]);
  // The same send again answers its first answer and moves nothing; the version it is on already moves nothing either.
  const again = await send(run, { content: "Read it.", revision: to }, { "idempotency-key": "move-1" });
  assert.deepEqual([again.status, again.body.message_id], [202, sent.body.message_id]);
  assert.equal((await send(run, { content: "Write crane.", revision: to })).status, 202);
  assert.match((await toldIn(run, 4)).read, /write/, "the tool taken away is refused to a model that calls it");
  assert.equal((await send(run, { content: "Read it." })).status, 202);
  assert.ok((await toldIn(run, 5)).read.includes("heron"), "and it wrote nothing");
  assert.equal((await api("GET", `/runs/${run}`)).body.revision_moves.length, 1);
});

for (const harness of ["claude-agent", "codex"]) {
  test(`on ${harness} a moved run's conversation gets the new instructions and tools, and stays as it is where only its description, its cap or its model changed`, { timeout: 180_000 }, async (t) => {
    const { api, edit, start, send, toldIn } = await server(t);
    assert.equal((await api("POST", "/agents", agent("mover", { ...V1, harness, model: harness === "codex" ? "openai/gpt-5.5" : V1.model }))).status, 201);
    const run = await start("mover");
    const was = await toldIn(run, 1);
    assert.deepEqual([was.version, was.conversation, was.each], ["one", null, false]);
    const described = await edit("mover", { description: "Another description.", max_cost_usd: 0.5 });
    assert.equal((await send(run, { content: "Go on.", revision: described })).status, 202);
    assert.deepEqual(await toldIn(run, 2), was, "told what it was told before");
    assert.equal((await api("GET", `/runs/${run}`)).body.cost.cap_usd, 1, "the run's own cap");
    const sent = await send(run, { content: "Go on.", revision: await edit("mover", { instructions: "Version two.", ...FEWER }) });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.deepEqual(await toldIn(run, 3), { version: "two", changed: true, tools: ["read"], conversation: sent.body.message_id, each: true });
    // It holds for the turns after it.
    assert.equal((await send(run, { content: "Go on." })).status, 202);
    assert.equal((await toldIn(run, 4)).conversation, sent.body.message_id);
  });
}

test("on codex a version whose server's tool alone was changed starts a new conversation: its body is the same", { timeout: 120_000 }, async (t) => {
  const fake = await startFakeMcp();
  t.after(() => fake.close());
  const { api, token, edit, start, send, toldIn } = await server(t);
  assert.equal((await api("PUT", "/settings/mcp-servers/gw", { url: fake.url, auth: { type: "none" } }, { authorization: `Bearer ${token}` })).status, 200);
  assert.equal((await api("POST", "/agents", agent("mover", { ...V1, harness: "codex", model: "openai/gpt-5.5", tools: ["read", "mcp:gw/add"] }))).status, 201);
  const run = await start("mover");
  await toldIn(run, 1);
  const from = (await api("GET", `/runs/${run}`)).body.revision;
  fake.tools.add.description = "Add two whole numbers.";
  const to = await edit("mover", {});
  assert.notEqual(to, from, "the save pinned the server's tool anew");
  const sent = await send(run, { content: "Go on.", revision: to });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const now = await toldIn(run, 2);
  assert.deepEqual([now.changed, now.conversation], [true, sent.body.message_id]);
});

test("a run without learning stays without it on a version that learns, and a run's learning ends on one that does not", { timeout: 120_000 }, async (t) => {
  const { api, store, edit, start, send } = await server(t, { runner: false, learning: "on" });
  const learns = async (run) => (await store.runs.launch(run)).body.learning !== undefined;
  for (const [id, first, second] of [["plain", undefined, true], ["learner", true, false]]) {
    const made = await api("POST", "/agents", agent(id, { ...V1, ...(first ? { learning: first } : {}) }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const run = await start(id);
    assert.equal(await learns(run), first === true);
    await store.runs.update(await store.claim(run, "runner-a", { leaseMs: 60_000 }), { state: "ended", outcome: "completed", summary: "Done.", costUsd: 0 });
    const sent = await send(run, { content: "Go on.", revision: await edit(id, { instructions: "Version two.", learning: second }) });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.equal(await learns(run), false, id);
  }
});

test("a run without a cap stays without one, whatever the new version's", { timeout: 120_000 }, async (t) => {
  const { api, edit, start, send, toldIn } = await server(t);
  await api("POST", "/agents", agent("free", V1));
  const run = await start("free", { max_cost_usd: undefined });
  await toldIn(run, 1);
  assert.equal((await send(run, { content: "Go on.", revision: await edit("free", { instructions: "Version two.", max_cost_usd: 0.5 }) })).status, 202);
  assert.equal((await toldIn(run, 2)).version, "two");
  assert.equal((await api("GET", `/runs/${run}`)).body.cost.cap_usd, null);
});

test("a run with no network moved to another version keeps none", { timeout: 120_000 }, async (t) => {
  const { api, store, edit, start, send, toldIn } = await server(t);
  await api("POST", "/agents", agent("mover", V1));
  const run = await start("mover", { egress: "none" });
  await toldIn(run, 1);
  const two = await edit("mover", { instructions: "Version two." });
  assert.equal((await send(run, { content: "Go on.", revision: two })).status, 202);
  assert.equal((await toldIn(run, 2)).version, "two");
  assert.deepEqual([(await store.runs.launch(run)).body.egress, (await api("GET", `/runs/${run}`)).body.egress], ["none", "none"]);
});

test("what a run can't move to is refused in words, and the run is as it was", { timeout: 180_000 }, async (t) => {
  const { api, store, edit, start, send, toldIn, refused, ...rest } = await server(t);
  for (const id of ["mover", "other"]) await api("POST", "/agents", agent(id, V1));
  const run = await start("mover");
  await toldIn(run, 1);
  const go = (revision, more) => ({ content: "Go on.", revision, ...more });
  const other = (await api("GET", "/agents/other")).body.revision;
  assert.deepEqual(await refused(run, go(other)), [422, "input_invalid", "revision_unknown"]);
  assert.deepEqual(await refused(run, go("rev-none")), [422, "input_invalid", "revision_unknown"]);
  const two = await edit("mover", { instructions: "Version two." });
  // The host alone names a version: never the owner in their console, nor a token sent for a person.
  assert.equal((await refused(run, go(two), asOwner(rest)))[1], "forbidden");
  assert.equal((await refused(run, go(two), (method, path, body) => api(method, path, body, { "agentrun-caller": "person-1" })))[1], "forbidden");
  for (const [more, field] of [[{ expect_mode: "steer" }, "expect_mode"], [{ max_cost_usd: 0.5 }, "max_cost_usd"], [{ effort: 3 }, "effort"]]) assert.deepEqual(await refused(run, go(two, more)), [422, "input_invalid", field]);
  assert.deepEqual(await refused(run, { content: "Go on.", effort: "low" }), [422, "input_invalid", "effort"]);
  assert.deepEqual(await refused(run, go(await edit("mover", { harness: "codex", model: "openai/gpt-5.5" }))), [409, "not_continuable", "revision_harness"]);
  await api("POST", "/agents/mover/archive");
  assert.deepEqual(await refused(run, go(two)), [409, "not_continuable", "archived"]);
  await api("POST", "/agents/mover/unarchive");
  // An older runner beside this server's own could take the run: asked again once it is gone, nothing written.
  const older = { runner: "runner-old", incarnation: "i-old", refused: null, slots: 1, version: "0.1.0-beta.1479" };
  await store.runners.put(older);
  assert.equal((await api("GET", "/capabilities")).body.features.messages.revision, false);
  assert.deepEqual(await refused(run, go(two)), [503, "unavailable"]);
  await store.runners.remove(older.runner, older.incarnation);
  assert.equal((await api("GET", "/capabilities")).body.features.messages.revision, true);
  assert.equal((await send(run, go(two))).status, 202, "and it still takes a version it can go on with");
  assert.equal((await toldIn(run, 2)).version, "two");
});

test("the effort a person picked goes on with the run, on a new version and on the one it is on; without it the version's own holds", { timeout: 120_000 }, async (t) => {
  const { api, edit, start, send, toldIn } = await server(t);
  await api("POST", "/agents", agent("mover", V1));
  const run = await start("mover", { effort: "low" });
  await toldIn(run, 1);
  const effort = async () => (await api("GET", `/runs/${run}`)).body.effort;
  assert.equal(await effort(), "low");
  const two = await edit("mover", { instructions: "Version two." });
  assert.equal((await send(run, { content: "Go on.", revision: two, effort: "high" })).status, 202);
  await toldIn(run, 2);
  assert.equal(await effort(), "high");
  assert.equal((await send(run, { content: "Go on.", revision: two, effort: "medium" })).status, 202);
  await toldIn(run, 3);
  assert.equal(await effort(), "medium");
  assert.equal((await send(run, { content: "Go on.", revision: await edit("mover", { instructions: "Version three." }) })).status, 202);
  assert.equal((await toldIn(run, 4)).version, "three");
  assert.notEqual(await effort(), "medium", "the picked one was for the version before");
});

test("on pi a person's follow-up names a version beside the turn it follows and what learning keeps of it", { timeout: 120_000 }, async (t) => {
  const { api, store, edit, start, send, toldIn, refused } = await server(t);
  await api("POST", "/agents", agent("mover", V1));
  const run = await start("mover");
  await toldIn(run, 1);
  const first = (await api("GET", `/runs/${run}`)).body.completed_turn;
  const two = await edit("mover", { instructions: "Version two." });
  const follows = (after, more) => ({ content: "The host's text. Go on.", revision: two, expect_mode: "follow_up", follow_up_after: after, ...more });
  assert.deepEqual(await refused(run, follows(first, { model_access: { kind: "model_key" } })), [422, "input_invalid", "model_access"]);
  const sent = await send(run, follows(first, { said: "Go on." }), { "idempotency-key": "person-1" });
  assert.deepEqual([sent.status, sent.body.mode, sent.body.agent_version], [202, "follow_up", 2], JSON.stringify(sent.body));
  assert.equal((await toldIn(run, 2)).version, "two");
  // A turn that is no longer the run's last is followed by nothing.
  for (const [key, revision] of [["person-2", two], ["person-3", undefined]]) {
    const late = await send(run, follows(first, { revision }), { "idempotency-key": key });
    assert.deepEqual([late.status, late.body.error?.details?.reason], [412, "mode_not_expected"], `as a follow-up without a version: ${JSON.stringify(late.body)}`);
  }
  const second = (await api("GET", `/runs/${run}`)).body.completed_turn;
  assert.notEqual(second, first);
  assert.equal((await send(run, follows(second, { learn: false }), { "idempotency-key": "person-4" })).status, 202);
  await toldIn(run, 3);
  const kept = (await store.commands(run, 0)).filter(({ kind }) => kind === "steer").map(({ body }) => [body.said, body.learn]);
  assert.deepEqual(kept, [["Go on.", undefined], [undefined, false]]);
});

/** Agent `mover`, `runs` runs of it after a turn each, and its version `kept`, whose computer keeps files. `on.write` is called before a message is written, `on.go` right before each try to open a run again
 *  with "Go on."; `written` has the texts of the messages that tried to open a run again. */
async function toKept(t, runs) {
  const on = {}, written = [];
  const opened = async (...args) => {
    const store = await openStore(...args);
    const { reopen } = store.runs;
    t.mock.method(store.runs, "reopen", async function (run, command, ...more) {
      written.push(command.body.text);
      if (command.body.text === "Go on.") await on.go?.();
      return reopen.call(this, run, command, ...more);
    });
    return store;
  };
  const { api, data, store, edit, start, send } = await server(t, { runner: false, openStore: opened, beforeSubmit: () => on.write?.() });
  assert.equal((await api("POST", "/agents", agent("mover", V1))).status, 201);
  /** Runs what `run` was sent, as a runner does. */
  const turn = async (run) => {
    const claim = await store.claim(run, "runner-a", { leaseMs: 60_000 });
    for (const { id, takenAt } of await store.commands(run, 0)) if (takenAt === null) await store.take(claim, id);
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done.", costUsd: 0 });
  };
  const ids = [];
  for (let n = 0; n < runs; n++) await turn(ids[ids.push(await start("mover")) - 1]);
  /** Another's message to `run` through another server on the store, and the turn it opens, to its end. */
  const other = async (run) => {
    await store.runs.reopen(run, { kind: "steer", body: { text: "Another's.", message_id: randomBytes(8).toString("hex") } });
    await turn(run);
  };
  const kept = await edit("mover", { instructions: "Version two." });
  // No computer that keeps files is set up here, so the version's row alone says it has one.
  const db = await raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(data, "store.sqlite"), { timeout: 30_000 });
  const { body } = await db.get("SELECT body FROM revisions WHERE id = ?", kept);
  await db.run("UPDATE revisions SET body = ? WHERE id = ?", JSON.stringify({ ...JSON.parse(body), computer: { kind: "none", volumes: { "/data": "shared" } } }), kept);
  await db.close();
  return { store, send, on, written, ids, kept, other, said: async (run) => (await store.commands(run, 0)).map((row) => row.body.text) };
}

test("another's turn that ends while a move to a computer that keeps files is written is told to nobody: it goes through once, and is refused where the team was given a place in that turn", { timeout: 120_000 }, async (t) => {
  const { store, send, on, written, ids: [plain, given], kept, other, said } = await toKept(t, 2);
  on.write = () => other(plain);
  const key = { "idempotency-key": "move-1" };
  const moved = await send(plain, { content: "Go on.", revision: kept }, key);
  assert.equal(moved.status, 202, JSON.stringify(moved.body));
  assert.deepEqual([(await store.runs.get(plain)).revisionId, await said(plain)], [kept, ["Another's.", "Go on."]]);
  delete on.write;
  const again = await send(plain, { content: "Go on.", revision: kept }, key);
  assert.deepEqual([again.body.message_id, (await said(plain)).length], [moved.body.message_id, 2], "a repeat is answered as the first");

  written.length = 0;
  on.write = async () => {
    await other(given);
    await givePlace(store, given, "location", async () => undefined);
  };
  const { revisionId } = await store.runs.get(given);
  const no = await send(given, { content: "Go on.", revision: kept });
  assert.deepEqual([no.status, no.body.error.details?.reason], [409, "revision_computer"], JSON.stringify(no.body));
  assert.match(no.body.error.message, /keeps files after a run/);
  assert.deepEqual([(await store.runs.get(given)).revisionId, await said(given), written], [revisionId, ["Another's."], ["Go on."]], "refused at the first look anew");
});

test("a move to a computer that keeps files with a turn ended at each of three tries writes nothing and says to send it again, which it takes under the same key", { timeout: 120_000 }, async (t) => {
  const { store, send, on, written, ids: [run], kept, other, said } = await toKept(t, 1);
  const { revisionId } = await store.runs.get(run);
  on.go = () => other(run);
  const move = () => send(run, { content: "Go on.", revision: kept }, { "idempotency-key": "move-1" });
  const { status, body: { error } } = await move();
  assert.deepEqual([status, error.code, error.message], [503, "unavailable", "The run moved on while this message was written, so nothing was: send it again."]);
  assert.equal(written.length, 3);
  assert.deepEqual([(await store.runs.get(run)).revisionId, (await said(run)).includes("Go on.")], [revisionId, false]);
  delete on.go;
  assert.equal((await move()).status, 202);
  assert.deepEqual([(await store.runs.get(run)).revisionId, (await said(run)).filter((text) => text === "Go on.").length], [kept, 1]);
});

test("a run at work is moved by no message: 412, and its turn ends on the version it began with", { timeout: 120_000 }, async (t) => {
  const { api, store, edit, start, refused } = await server(t, { runner: false });
  await api("POST", "/agents", agent("mover", V1));
  const run = await start("mover");
  const from = (await store.runs.get(run)).revisionId;
  const two = await edit("mover", { instructions: "Version two." });
  assert.deepEqual(await refused(run, { content: "Go on.", revision: two }), [412, "precondition_failed", "mode_not_expected"]);
  assert.equal((await store.runs.get(run)).revisionId, from);
});

test("credentials a moving message leaves out are gone in its write: none is the run's, and what it held is kept only to be cut", { timeout: 120_000 }, async (t) => {
  const { api, store, data, edit, start, send } = await server(t, { runner: false });
  await api("POST", "/agents", agent("mover", V1));
  const key = Buffer.from(readFileSync(join(data, "seal", "seal.key"), "utf8").split("\n")[0].trim(), "base64");
  const opened = async (run) => openRunLaunch(key, run, (await store.runs.launch(run)).sealed);
  const [SERVER, TOOL, ACCOUNT] = [1, 2, 3].map(() => randomBytes(16).toString("hex"));
  const HELD = { mcp: { gw: { headers: { authorization: `Bearer ${SERVER}` } } }, keys: { HELD_TOOL_KEY: TOOL }, onepassword: ACCOUNT };
  // A turn's end erases what the run held, so no door of the store leaves one that holds it still: written to its row.
  const holding = async () => {
    const run = await start("mover");
    const claim = await store.claim(run, "runner-a", { leaseMs: 60_000 });
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done.", costUsd: 0 });
    const db = await raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(data, "store.sqlite"), { timeout: 30_000 });
    await db.run("UPDATE run_launch SET sealed = ? WHERE run_id = ?", sealRunLaunch(key, run, HELD), run);
    await db.close();
    assert.deepEqual(await opened(run), HELD);
    return run;
  };
  const [stays, moves] = [await holding(), await holding()];
  const two = await edit("mover", { instructions: "Version two." });
  assert.equal((await send(stays, { content: "Go on." })).status, 202);
  assert.deepEqual(await opened(stays), HELD, "a message without a version leaves them");
  assert.equal((await send(moves, { content: "Go on.", revision: two })).status, 202);
  const { retired, ...held } = await opened(moves);
  assert.deepEqual(held, {});
  for (const value of [SERVER, TOOL, ACCOUNT]) assert.ok(retired.some((one) => one.includes(value)), value);
});

test("in the store the version, the launch and the message are one write: one that fails in the middle leaves the run whole on the version it was on", async (t) => {
  const NOW = Date.parse("2026-12-01T12:00:00Z");
  const { store } = await storeOn(t, { clock: { now: NOW } });
  await store.agents.create({ id: "agent-1", name: "A" }, { id: "rev-1", kind: "agentic", body: { instructions: "One." } });
  await store.agents.addRevision({ agentId: "agent-1", id: "rev-2", kind: "agentic", body: { instructions: "Two." } });
  await store.agents.create({ id: "agent-2", name: "B" }, { id: "rev-other", kind: "agentic", body: { instructions: "Other." } });
  const run = async (id, end = { state: "ended", outcome: "completed", summary: "Done." }) => {
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { title: "one", place: { mode: "runner" } } });
    if (end) await store.runs.update(await store.claim(id, "runner-a", { leaseMs: 60_000 }), end);
    return id;
  };
  const state = async (id) => { const row = await store.runs.get(id); return [row.state, row.revisionId, (await store.runs.launch(id)).body.title, (await store.commands(id, 0)).length]; };
  const move = (id, { from = "rev-1", to = "rev-2", relaunch = (body) => ({ ...body, title: "two" }) } = {}) => store.runs.reopen(id, { kind: "steer", body: { text: "Go on.", message_id: "msg-1" } }, { relaunch, revision: { from, to } });
  const whole = ["ended", "rev-1", "one", 0];
  const id = await run("run-1");
  await assert.rejects(move(id, { relaunch: () => { throw new Error("cut"); } }), /cut/);
  assert.deepEqual(await state(id), whole);
  for (const wrong of [{ from: "rev-2" }, { to: "rev-other" }, { to: "rev-none" }]) {
    await assert.rejects(move(id, wrong), RevisionMovedOn, JSON.stringify(wrong));
    assert.deepEqual(await state(id), whole);
  }
  await move(id);
  assert.deepEqual(await state(id), ["running", "rev-2", "two", 1]);
  const working = await run("run-2", null);
  await store.claim(working, "runner-a", { leaseMs: 60_000 });
  await assert.rejects(move(working), { name: "RunFinal" });
  assert.deepEqual((await state(working)).slice(1), ["rev-1", "one", 0]);
  const stopped = await run("run-3", { state: "stopped", outcome: "stopped", summary: "stopped" });
  await assert.rejects(move(stopped), { name: "RunFinal" });
  assert.deepEqual(await state(stopped), ["stopped", "rev-1", "one", 0]);
});

/** A run of agent `mover` that slept after its first turn, on a server whose launch hook brings its wakes. */
async function asleep(t) {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  const hook = await hookServer(t, (res) => res.writeHead(202, { "content-type": "application/json" }).end("{}"));
  const clock = fakeClock(new Date().toISOString());
  const at = await server(t, { triggerClock: clock, launchHook: { url: hook.url, secret: mintSecret() } });
  const { api, store, edit, start, send, toldIn } = at;
  await api("POST", "/agents", agent("mover", V1));
  const run = await start("mover");
  await toldIn(run, 1);
  /** The wake `id` of the run, come and handed to the host: what the host answers with. */
  const handed = async (id, n) => {
    const due = Math.ceil(clock.now() / 1000) * 1000 + 60_000, at = new Date(due).toISOString();
    await store.triggers.create({ id, agentId: "mover", name: id, enabled: true, source: { kind: "schedule", at }, nextAt: due, catchupWindowS: 3_600, target: { kind: "message_run", run_id: run, input: { content: "Wake." }, wake: { by: "run", reason: "Look again." } } });
    await until(() => (clock.to(at), clock.timer && (() => { const timer = clock.timer; if (timer.at <= due + 60_000) { clock.timer = null; timer.fire(); } })(), hook.got.length >= n), 30_000, `hand ${n}`);
    const { sent } = hook.got[n - 1];
    return { content: sent.input.content, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } };
  };
  return { at, api, store, edit, send, toldIn, run, handed };
}

test("a wake's message moves its run too; a version the run can't go on with rests the wake in words, the run as it was", { timeout: 180_000 }, async (t) => {
  const { store, edit, send, toldIn, run, handed } = await asleep(t);
  const first = await handed("trg_one", 1);
  const two = await edit("mover", { instructions: "Version two." });
  const sent = await send(run, { ...first, revision: two });
  assert.deepEqual([sent.status, sent.body.agent_version], [202, 2], JSON.stringify(sent.body));
  assert.deepEqual([(await toldIn(run, 2)).version, (await store.runs.get(run)).revisionId], ["two", two]);
  const again = await send(run, { ...first, revision: two });
  assert.deepEqual([again.status, again.body.message_id, again.body.agent_version], [202, sent.body.message_id, 2], "brought twice, it is one message");
  const second = await handed("trg_two", 2);
  const away = await send(run, { ...second, revision: await edit("mover", { harness: "codex", model: "openai/gpt-5.5" }) });
  assert.deepEqual([away.status, away.body.error?.details?.reason], [409, "revision_harness"], JSON.stringify(away.body));
  assert.deepEqual([(await store.runs.get(run)).state, (await store.runs.get(run)).revisionId], ["ended", two]);
  await until(async () => (await store.triggers.firings("trg_two"))[0]?.status === "skipped", 10_000, "the wake rests");
  assert.match((await store.triggers.firings("trg_two"))[0].reason, /stays on the version it is on/);
});

test("a wake brought with a version while the run works on a person's message moves nothing: that turn ends on its own version, and the wake waits for it", { timeout: 120_000 }, async (t) => {
  const { at, store, edit, send, run, handed } = await asleep(t);
  const wake = await handed("trg_one", 1);
  const from = (await store.runs.get(run)).revisionId;
  await at.closeRunner();
  assert.equal((await send(run, { content: "One more thing." })).status, 202);
  const messages = (await store.commands(run, 0)).length;
  const brought = await send(run, { ...wake, revision: await edit("mover", { instructions: "Version two." }) });
  assert.deepEqual([brought.status, brought.body.error?.details?.reason], [409, "run_working"], JSON.stringify(brought.body));
  assert.deepEqual([(await store.runs.get(run)).revisionId, (await store.commands(run, 0)).length], [from, messages]);
  const firings = await store.triggers.firings("trg_one");
  assert.ok(firings.length === 2 && firings.some((one) => one.status === "due"), JSON.stringify(firings.map(({ status, reason }) => [status, reason])));
});

test("a stop right after a wake that moved its run ends that turn, with words of its host behind the wake's and the wake's row gone", { timeout: 120_000 }, async (t) => {
  const { at, api, store, edit, send, run, handed } = await asleep(t);
  const wake = await handed("trg_one", 1);
  const two = await edit("mover", { instructions: "Version two." });
  await at.closeRunner();
  const brought = await send(run, { ...wake, content: `${WAKE_WORDS}\n\nLook again.\n\nOne of your apps is not connected now.`, revision: two });
  assert.equal(brought.status, 202, JSON.stringify(brought.body));
  assert.equal(await store.triggers.remove("trg_one"), true);
  const stopped = await api("POST", `/runs/${run}/stop`);
  assert.deepEqual([stopped.status, stopped.body.stopped], [200, true], JSON.stringify(stopped.body));
  // No runner is there: the end one would write for the stop, unless the stop wrote it.
  const claim = await store.claim(run, "runner-b", { leaseMs: 30_000 });
  if (claim) await store.runs.update(claim, { state: "stopped", outcome: "stopped", summary: "stopped" });
  const message = (await store.commands(run, 0)).find((row) => row.body?.message_id === brought.body.message_id);
  assert.ok(message.refused, "its message opens the run no more");
  assert.deepEqual([(await store.runs.get(run)).state, (await store.runs.get(run)).revisionId], ["stopped", two]);
});
