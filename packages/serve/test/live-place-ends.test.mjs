// A place shared while the agent works ends with the turn or a stop, whichever comes first, and an answer beside either
// leaves none: each pair in both orders, by a server's store and a runner's. A message that opens no turn leaves it. Every
// place here is the Brandenburg Gate's.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { endsLive, liveFromKey, liveKey, liveOverKey } from "../dist/store/live-place-keys.js";
import { endLive, liveRows, putLive } from "../dist/live-place.js";
import { IDLE_PAUSED_WORDS } from "../dist/idle-pause.js";
import { HOLD_TURN, KINDS } from "../dist/runner/journal-kinds.js";
import { wakeTarget } from "../dist/run-wakes.js";
import { HOST_PHASE } from "../dist/timeline/index.js";
import { CommandRaced, openStore, RunFinal } from "../dist/store/index.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
import { client, onPostgres, raw, schemaOf, serverStoreOnTarget } from "./store-target.mjs";
import { agent, answered, follow, serve } from "./support.mjs";

const given = { latitude: 52.52, longitude: 13.38, accuracy_m: 1000, at: new Date(T0).toISOString(), live: true };

/** A server's store and a runner's on one database, and `begin`: a run at work whose person shares a place or not yet,
 *  with the three writes as each side makes them. */
async function sides(t) {
  const { store: server, file } = await storeOn(t);
  const { store: runner } = await storeOn(t, { file, role: "runner" });
  const begin = async (id, shares) => {
    await queued(server, id);
    const claim = await runner.claim(id, "runner-a", { leaseMs: 30_000 });
    const journal = runner.journal(claim);
    await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
    if (shares) for (const [key, value] of Object.entries(await liveRows(server, id, "ada", given, T0))) if (value) await server.settings.put(key, value);
    const over = await journal.mintId();
    const entry = (kind, data = {}) => commitWrites(journal, [{ type: "entry", value: { id: over, conversationId: 1, kind, data } }], BACKGROUND_CONTEXT);
    const questionMark = await server.runs.listMark(id);
    const settings = await liveRows(server, id, "ada", given, T0);
    return {
      answer: () => server.command(id, { kind: "steer", body: { text: "Here.", message_id: `m-${id}`, reopens: false } }, { by: "ada", questionMark, settings }),
      stop: () => server.command(id, { kind: "stop" }),
      // The record of another person's command in a terminal goes to the model.
      record: () => server.wroteBeside(id, "bob", true),
      // The turn's end that ends the run, the pause at its cap, and the hold for an attached client.
      end: () => {
        journal.stage({ run: { state: "ended", summary: "done" }, effect: over });
        return entry(KINDS.end);
      },
      cap: () => {
        journal.stage({ run: { state: "parked", summary: "at its cap" }, effect: over });
        return entry(KINDS.budget);
      },
      hold: () => entry(HOLD_TURN),
      // A pause with nothing to do, which the run's own wakes may open.
      idle: () => {
        journal.stage({ run: { state: "parked", summary: IDLE_PAUSED_WORDS }, effect: over });
        return entry(HOST_PHASE, { summary: IDLE_PAUSED_WORDS, at: T0, takesWakes: true });
      },
      // A park in words of its own, and one that the release writes.
      park: (more) => {
        journal.stage({ run: { state: "parked", summary: "Resting.", ...more }, effect: over });
        return entry(HOST_PHASE, { summary: "Resting.", at: T0 });
      },
      release: (more) => runner.release(claim, { state: "parked", ...more }),
      why: () => server.settings.get(liveOverKey(id)),
      left: () => server.settings.get(liveKey(id)),
    };
  };
  return { begin, server, runner, file, schema: schemaOf(file) };
}

/** Both writes, the first asked first: on SQLite, which has one writer, the second once the first is done. */
async function together(t, schema, id, first, second) {
  if (!onPostgres) return [...await Promise.allSettled([first()]), ...await Promise.allSettled([second()])];
  const holder = await client(schema);
  t.after(() => holder.end());
  await holder.query("BEGIN");
  assert.equal((await holder.query("SELECT 1 FROM settings WHERE key = $1 FOR UPDATE", [liveKey(id)])).rowCount, 1);
  const both = [];
  for (const write of [first, second]) {
    both.push(write());
    both.at(-1).catch(() => undefined);
    for (const until = Date.now() + 8_000; ; await new Promise((resolve) => setTimeout(resolve, 20))) {
      const { rows } = await holder.query("SELECT COUNT(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND split_part(a.application_name, ':', 2) = $1", [schema]);
      if (rows[0].n >= both.length) break;
      assert.ok(Date.now() < until, `${rows[0].n} wait, not ${both.length}`);
    }
  }
  await holder.query("COMMIT");
  return Promise.allSettled(both);
}

const WORDS = { answer: "an answer", stop: "a stop", record: "the record of another person's command", end: "end", cap: "pause at its cap", hold: "hold for an attached client" };
for (const end of ["end", "cap", "hold"]) for (const act of ["answer", "stop", "record"]) {
  test(`${WORDS[act]} beside the turn's ${WORDS[end]}, in either order: the shared place ends with the turn`, { timeout: 60_000 }, async (t) => {
    const { begin, schema } = await sides(t);
    for (const order of [[act, end], [end, act]]) {
      const id = `run-${order.join("-")}`;
      const run = await begin(id, true);
      const [first, second] = await together(t, schema, id, run[order[0]], run[order[1]]);
      assert.equal(first.status, "fulfilled", `${order[0]} first: ${first.reason}`);
      // Asked second, the end is written; what comes after it is refused for it, but a stop of a run that only waits.
      if (order[1] === end || act === "record" || (act === "stop" && end !== "end")) assert.equal(second.status, "fulfilled", `${order[1]} second: ${second.reason}`);
      else assert.ok(second.reason instanceof (act === "answer" ? CommandRaced : RunFinal), `${second.reason}`);
      assert.equal(await run.left(), undefined, order.join(", then "));
    }
  });
}

test("with no place shared, as on every server with the setting off, a stop, a message and the turn's end at once, by two servers, all end: none waits for another in a circle, and nothing is written of a place", { timeout: 60_000 }, async (t) => {
  const { begin, server } = await sides(t);
  for (let round = 0; round < 12; round += 1) {
    const id = `run-off-${round}`;
    const run = await begin(id, false);
    const over = ["end", "cap", "hold"][round % 3];
    const message = () => server.command(id, { kind: "steer", body: { text: "Go on." } });
    const writes = [run.stop, message, run[over]];
    const turned = writes.map((_, i) => writes[(i + round) % 3]);
    const done = await Promise.allSettled(turned.map((write) => write()));
    // The turn's end is always written; what comes after the run's own is refused for it, and for nothing else.
    assert.equal(done[turned.indexOf(run[over])].status, "fulfilled", `round ${round}`);
    for (const { reason } of done) assert.ok(reason === undefined || (over === "end" && reason instanceof RunFinal), `round ${round}: ${reason}`);
    assert.deepEqual([await run.left(), await run.why(), await server.settings.all({ prefix: liveFromKey(id, "") })], [undefined, undefined, []]);
  }
});

test("a first answer that shares, beside the turn's end: the end is written, and no place is left", { timeout: 60_000 }, async (t) => {
  const { begin } = await sides(t);
  for (let round = 0; round < 12; round += 1) {
    const run = await begin(`run-${round}`, false);
    const over = ["end", "cap", "hold"][round % 3];
    const endFirst = round % 2 === 0;
    const writes = endFirst ? [run[over], run.answer] : [run.answer, run[over]];
    const done = await Promise.allSettled(writes.map((write) => write()));
    const [ended, answer] = endFirst ? done : [done[1], done[0]];
    assert.equal(ended.status, "fulfilled", `round ${round}: ${ended.reason}`);
    assert.ok(answer.status === "fulfilled" || answer.reason instanceof CommandRaced, `round ${round}: ${answer.reason}`);
    assert.equal(await run.left(), undefined, `round ${round}`);
  }
});

test("a message that would open a run at work is refused, and the place shared in its turn is still there", { timeout: 60_000 }, async (t) => {
  const { begin, server } = await sides(t);
  const run = await begin("run-works", true);
  const shared = await run.left();
  assert.ok(shared);
  await assert.rejects(server.runs.reopen("run-works", { kind: "steer", body: { text: "Go on." } }), RunFinal);
  assert.deepEqual(await run.left(), shared);
});

test("while a stop waits, a message that opens no run again and an answer that shares are refused, and one for the next turn is taken: whoever writes, the sharing is over by the stop", { timeout: 60_000 }, async (t) => {
  const { begin, server } = await sides(t);
  const run = await begin("run-stopping", true);
  await run.stop();
  const over = async () => assert.deepEqual([await run.left(), await run.why()], [undefined, "stop"]);
  await over();
  const send = (by, more) => server.command("run-stopping", { kind: "steer", body: { text: "Where are they?", message_id: `m-${by}`, ...more } }, { by });
  for (const by of ["ada", "bob"]) await assert.rejects(send(by, { reopens: false }), RunFinal);
  await assert.rejects(run.answer(), RunFinal);
  assert.deepEqual((await server.commands("run-stopping", 0)).map((one) => one.kind), ["stop"]);
  await over();
  for (const by of ["ada", "bob"]) await send(by);
  await over();
  await run.end();
  await over();
});

test("an event that brings the run a message ends the shared place in the same write", { timeout: 60_000 }, async (t) => {
  const { begin, server } = await sides(t);
  const run = await begin("run-event", true);
  const { agentId } = await server.runs.get("run-event");
  await server.triggers.create({ id: "trg-1", agentId, name: "hook", enabled: true, source: { kind: "webhook" }, target: {}, nextAt: null, catchupWindowS: 3600 });
  await server.triggers.record("trg-1", [{ key: "k-1", by: "webhook", nominalAt: T0, status: "due", attrs: {} }]);
  const send = (key) => server.triggers.message({ triggerId: "trg-1", key }, "run-event", { kind: "steer", body: { text: "Where are they?" } }, { max: 5, reason: "full" });
  assert.equal(await send("k-none"), undefined);
  assert.ok(await run.left(), "one that is not delivered ends nothing");
  assert.equal((await send("k-1"))?.sent, true);
  assert.deepEqual([await run.left(), await run.why()], [undefined, "other"]);
});

test("a run that parks ends the shared place in that write, whatever its words, unless the park says that it goes on", { timeout: 60_000 }, async (t) => {
  const { begin, server } = await sides(t);
  for (const by of ["park", "release"]) {
    const [rests, goesOn] = [await begin(`run-${by}`, true), await begin(`run-${by}-on`, true)];
    const shared = await goesOn.left();
    await rests[by]();
    await goesOn[by]({ sharesOn: true });
    for (const id of [`run-${by}`, `run-${by}-on`]) assert.equal((await server.runs.get(id)).state, "parked");
    assert.deepEqual([await rests.left(), await rests.why()], [undefined, "other"], by);
    assert.deepEqual([await goesOn.left(), await goesOn.why()], [shared, undefined], by);
  }
});

test("the write that ends a shared place finds it by its key and touches no row where none is shared", { timeout: 60_000 }, async (t) => {
  const { begin, server, file } = await sides(t);
  const [plain, shares] = [await begin("run-plain", false), await begin("run-shares", true)];
  const direct = await raw(file);
  t.after(() => direct.close());
  // Enough other rows that a scan of them all would cost more than the index.
  await direct.exec(`WITH d(x) AS (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9))
    INSERT INTO settings (key, value, updated_at) SELECT 'other:' || a.x || b.x || c.x || e.x, '1', 0 FROM d a, d b, d c, d e`);
  await direct.exec("ANALYZE settings");
  const rows = () => direct.all("SELECT * FROM settings ORDER BY key");
  const before = await rows();
  assert.ok(before.length > 10_000);

  const [sql, ...params] = endsLive("run-plain", "other");
  const plan = await direct.all(`EXPLAIN ${onPostgres ? "(ANALYZE, FORMAT JSON)" : "QUERY PLAN"} ${sql}`, ...params);
  t.diagnostic(JSON.stringify({ dialect: direct.kind, plan }));
  if (onPostgres) {
    const nodes = [];
    const visit = (node) => (nodes.push(node), node.Plans?.forEach(visit));
    visit(plan[0]["QUERY PLAN"][0].Plan);
    assert.ok(nodes.some((node) => node["Index Name"] === "settings_pkey"), "by the primary key");
    assert.ok(nodes.every((node) => node["Node Type"] !== "Seq Scan" && node["Actual Rows"] === 0), "no scan of the table, no row read or written");
  } else {
    assert.deepEqual(plan.map((row) => row.detail), ["SEARCH settings USING INDEX sqlite_autoindex_settings_1 (key=?)"]);
  }
  assert.equal((await direct.run(sql, ...params)).changes, 0);

  await plain.release();
  assert.equal((await server.runs.get("run-plain")).state, "parked");
  assert.deepEqual(await rows(), before, "a run that shares none parks and leaves every row as it was");
  const [again, ...bound] = endsLive("run-shares", "other");
  assert.equal((await direct.run(again, ...bound)).changes, 1, "where one is shared, that row alone");
  assert.deepEqual([await shares.left(), await shares.why()], [undefined, "other"]);
});

test("shared, ended and shared again by the server's own routes, then parked by a release: the release lands, with one word on the end and no place", { timeout: 120_000 }, async (t) => {
  await serverStoreOnTarget();
  const { api, store, data } = await serve(t, { faux: new URL("./fixtures/faux-live-place.mjs", import.meta.url).pathname, deviceAnswers: "location", liveLocation: "1" });
  const runner = await openStore({ dataDir: data, role: "runner" });
  try {
    await answered(api("POST", "/agents", agent("guide", { tools: ["ask_person"] })), 201);
    const steps = await mkdtemp(join(tmpdir(), "live-place-"));
    const questions = [{ question: "Where are you?", wants: "location", live: true }];
    const id = (await answered(api("POST", "/agents/guide/runs", { input: { content: JSON.stringify({ steps, questions }) } }), 202)).body.run_id;
    const place = { latitude: 52.52, longitude: 13.38, accuracy_m: 1000, at: new Date(Date.now() - 60_000).toISOString() };
    const share = async () => {
      await follow(api, id, ["input_required", "failed"]);
      const { pending } = (await api("GET", `/runs/${id}`)).body;
      await answered(api("POST", `/runs/${id}/messages`, { answers: [{ question: 0, given: { ...place, live: true } }], question_asked_at: pending.asked_at }), 202);
      // Taken up again: a runner has the run, and the answer with it. One still to be taken would open the parked run at once.
      for (const end = Date.now() + 30_000; ; await new Promise((resolve) => setTimeout(resolve, 20))) {
        const row = await store.runs.get(id);
        if (row.state === "running" && row.runner !== null && (await store.commands(id, 0)).every((one) => one.takenAt !== null)) return row;
        assert.ok(Date.now() < end, `the run works again: ${row.state}`);
      }
    };
    const rows = () => Promise.all([liveKey(id), liveOverKey(id)].map((key) => store.settings.get(key)));
    await share();
    assert.equal((await api("DELETE", `/runs/${id}/location`)).status, 204);
    assert.deepEqual(await rows(), [undefined, "stop"]);
    await writeFile(`${steps}/1`, "ask live");
    const { runner: name, epoch } = await share();
    const [shared, why] = await rows();
    assert.deepEqual([shared.point.latitude, why], [52.52, undefined], "a new sharing takes the word on the last one's end away");

    await runner.release({ runId: id, runner: name, epoch }, { state: "parked" });
    assert.equal((await store.runs.get(id)).state, "parked");
    assert.deepEqual(await rows(), [undefined, "other"]);
  } finally {
    await runner.close();
  }
});

test("a pause with nothing to do ends the shared place, and a wake the run set itself, which opens it then, any that is there, each in its own write", { timeout: 60_000 }, async (t) => {
  const { begin, server } = await sides(t);
  const run = await begin("run-wake", true);
  const { agentId } = await server.runs.get("run-wake");
  await server.triggers.create({ id: "own", agentId, name: "own", enabled: true, source: { kind: "schedule", at: new Date(T0).toISOString() }, target: wakeTarget("run-wake", { by: "run", reason: "Look again." }), nextAt: T0, catchupWindowS: 3600 });
  await server.triggers.record("own", [{ key: "k-1", by: "schedule", nominalAt: T0, status: "due", attrs: {} }]);
  const send = () => server.triggers.message({ triggerId: "own", key: "k-1", atPause: true }, "run-wake", { kind: "steer", body: { text: "Go on.", answers: false } }, { max: 5, reason: "full" });
  assert.ok((await send()).skipped);
  const shared = await run.left();
  assert.ok(shared, "one that waits behind the turn ends nothing");
  await run.idle();
  assert.deepEqual([await run.left(), await run.why()], [undefined, "other"]);
  // Shared again, as a new sharing is written: without the word on why the last one ended.
  await server.settings.remove(liveOverKey("run-wake"));
  await server.settings.put(liveKey("run-wake"), shared);
  assert.equal((await send()).sent, true);
  assert.deepEqual([await run.left(), await run.why()], [undefined, "other"]);
});

test("an answer that shares while an earlier message still waits shares nothing, and says so: whose that is, is not known", { timeout: 60_000 }, async (t) => {
  const { begin, server } = await sides(t);
  const run = await begin("run-waits", false);
  await server.command("run-waits", { kind: "steer", body: { text: "Where are they?" } }, { by: "bob" });
  const answer = await server.command("run-waits", { kind: "steer", body: { text: "Shared." } }, { by: "ada", settings: await liveRows(server, "run-waits", "ada", given, T0), unshared: { text: "Not shared." } });
  assert.deepEqual([await run.left(), await run.why(), answer.body.text], [undefined, "other", "Not shared."]);
});

test("whose words they are goes by the person a server token names: their own under another token end nothing, and nobody else is taken for them", { timeout: 60_000 }, async (t) => {
  const { store: server } = await storeOn(t);
  const ada = "token:one/user:ada";
  let n = 0;
  for (const [sharer, writer, own] of [
    [ada, ada, true],
    [ada, "token:two/user:ada", true],
    [ada, "token:one/user:bob", false],
    [ada, "token:two/user:bob", false],
    // No person's name is behind these, whatever they are called; two that name nobody are two.
    ["token:one/ada", "token:one/ada", true],
    ["token:one/ada", "token:two/ada", false],
    ["token:one", "token:two", false],
    ["key:one", "key:two", false],
    [ada, "token:one", false],
    [ada, "key:one", false],
    [ada, "key:one/user:ada", false],
    [ada, "trigger:one", false],
    [ada, "trigger:one/user:ada", false],
    [ada, undefined, false],
  ]) {
    const what = `${sharer}, then ${writer}`;
    const why = own ? undefined : writer === undefined ? "other" : "message";
    for (const [road, write] of [
      ["a message", (id) => server.command(id, { kind: "steer", body: { text: "Go on." } }, { by: writer })],
      ["a call declined with words", (id) => server.command(id, { kind: "deny", body: { approval: "a1", note: "Not so." } }, { by: writer })],
      ["a terminal's command", (id) => server.wroteBeside(id, writer, false)],
    ]) {
      const id = `run-whose-${n++}`;
      await queued(server, id);
      for (const [key, value] of Object.entries(await liveRows(server, id, sharer, given, T0))) if (value) await server.settings.put(key, value);
      await write(id);
      assert.deepEqual([(await server.settings.get(liveKey(id)))?.by, await server.settings.get(liveOverKey(id))], [own ? sharer : undefined, why], `${what}: ${road}`);
    }
    // Nor does one begin while the agent has the record of somebody else's command to read.
    const id = `run-whose-${n++}`;
    await queued(server, id);
    await server.wroteBeside(id, writer, true);
    await server.command(id, { kind: "steer", body: { text: "Shared." } }, { by: sharer, settings: await liveRows(server, id, sharer, given, T0), unshared: { text: "Not shared." } });
    assert.deepEqual([(await server.settings.get(liveKey(id)))?.by, await server.settings.get(liveOverKey(id))], [own ? sharer : undefined, why], `${what}: begun after`);
  }
});

test("another person's command in a terminal ends beside an answer that shares, by two servers: whichever is first, nothing is shared once its record goes to the model", { timeout: 60_000 }, async (t) => {
  const { begin, server, runner } = await sides(t);
  for (let round = 0; round < 8; round++) {
    const id = `run-beside-${round}`;
    const run = await begin(id, false);
    const settings = await liveRows(server, id, "ada", given, T0);
    const answer = () => runner.command(id, { kind: "steer", body: { text: "Shared." } }, { by: "ada", settings, unshared: { text: "Not shared." } });
    await Promise.all(round % 2 ? [answer(), run.record()] : [run.record(), answer()]);
    assert.deepEqual([await run.left(), await run.why()], [undefined, "message"]);
  }
});

test("a place shared anew beside a new point and the end of the one before, by two servers: no write fails, and why the last one ended never stands beside a shared place", { timeout: 60_000 }, async (t) => {
  const { begin, server, runner } = await sides(t);
  const { live: _, ...point } = given;
  for (let round = 0; round < 12; round += 1) {
    const id = `run-anew-${round}`;
    const run = await begin(id, true);
    const moment = { id, terminal: false, paused: false, waitsOnPerson: false, awaitingAnswer: false };
    // Every other time one has ended already, so that its word stands as the new one begins.
    if (round % 2) await endLive(server, moment, "ada");
    const writes = [run.answer, () => putLive(runner, moment, "ada", { ...point, at: new Date(T0 + 1_000).toISOString() }, T0 + 1_000), () => endLive(runner, moment, "ada")];
    const done = await Promise.allSettled([...writes.slice(round % 3), ...writes.slice(0, round % 3)].map((write) => write()));
    assert.deepEqual(done.map((one) => one.reason), [undefined, undefined, undefined], `round ${round}`);
    const [place, why] = [await run.left(), await run.why()];
    assert.ok((place === undefined) !== (why === undefined), `round ${round}: ${place && "a place"}, ${why}`);
  }
});
