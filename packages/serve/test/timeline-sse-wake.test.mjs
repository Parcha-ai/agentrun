import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { timelineWake } from "../dist/live/timeline-wake.js";
import { wakeCommands } from "../dist/store/command-wake.js";
import { openStore } from "../dist/store/index.js";
import { agent, serve, withEnv } from "./support.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL } from "./store-target.mjs";

async function* frames(server, runId, signal, { after, limit } = {}) {
  const url = new URL(`/v2/runs/${runId}/timeline`, server.url);
  if (limit !== undefined) url.searchParams.set("limit", String(limit));
  const response = await fetch(url, {
    headers: {
      authorization: `Bearer ${server.token}`, accept: "text/event-stream",
      ...(after === undefined ? {} : { "Last-Event-ID": String(after) }),
    },
    signal,
  });
  assert.equal(response.status, 200);
  let pending = "";
  for await (const text of response.body.pipeThrough(new TextDecoderStream())) {
    pending += text;
    let boundary;
    while ((boundary = pending.indexOf("\n\n")) !== -1) {
      const frame = pending.slice(0, boundary);
      pending = pending.slice(boundary + 2);
      if (frame.startsWith(":")) continue;
      const lines = Object.fromEntries(frame.split("\n").map((line) => {
        const colon = line.indexOf(":");
        return [line.slice(0, colon), line.slice(colon + 1).trimStart()];
      }));
      yield { event: lines.event, id: lines.id, data: JSON.parse(lines.data) };
    }
  }
}

async function useTimelineStore(t) {
  if (PG_URL) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
}

test("timeline SSE resumes a live run and sends the final rows before one end without replaying the journal", { timeout: 40_000 }, async (t) => {
  await useTimelineStore(t);
  const wakeJournals = [];
  const server = await serve(t, {
    runner: false, listerIdleMs: Infinity,
    openStore: async (options) => {
      const store = await openStore(options);
      return new Proxy(store, {
        get(target, key) {
          if (key === "journal") return (claim) => {
            if (claim.runner === "live-view") wakeJournals.push(claim.runId);
            return target.journal(claim);
          };
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  });
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]);
  let stream;
  let resumed;
  try {
    assert.equal((await server.api("POST", "/agents", agent("sse"))).status, 201);
    const started = await server.api("POST", "/agents/sse/runs", { input: { content: "First question." } });
    assert.equal(started.status, 202);
    const runId = started.body.run_id;
    const claim = await server.store.claim(runId, "writer", { leaseMs: 60_000 });
    assert.ok(claim);
    const journal = server.store.journal(claim);
    const entry = async (kind, role, text) => ({ id: await journal.mintId(), conversationId: 1, kind,
      model: [{ role, ...(role === "assistant" ? { stopReason: "stop" } : {}), content: [{ type: "text", text }], timestamp: Date.now() }],
    });
    await commitWrites(journal, [{ type: "conversation", value: { id: 1 } },
      { type: "entry", value: await entry("pi.user", "user", "First question.") }], BACKGROUND_CONTEXT);
    stream = frames(server, runId, signal);
    const initial = (await stream.next()).value;
    assert.equal(initial.event, "rows");
    assert.equal(initial.id, String(initial.data.next_after));
    assert.ok(initial.data.rows.some((row) => row.text === "First question."));
    assert.deepEqual(wakeJournals, [], "the SSE wake never opens a claim journal to replay history");

    resumed = frames(server, runId, signal, { after: initial.id });
    const caughtUp = (await resumed.next()).value;
    assert.equal(caughtUp.event, "rows");
    assert.equal(caughtUp.data.final, false);
    assert.deepEqual(caughtUp.data.rows, [], "Last-Event-ID skips the rows already received");

    // An ordinary commit sends no command hint. The activity read still finds it.
    await commitWrites(journal, [{ type: "entry", value: await entry("pi.user", "user", "Extra context.") }], BACKGROUND_CONTEXT);
    const [liveUpdate, resumedUpdate] = await Promise.all([stream.next(), resumed.next()]);
    const changed = liveUpdate.value;
    assert.equal(changed.event, "rows");
    assert.equal(changed.data.final, false);
    assert.ok(changed.data.rows.some((row) => row.text === "Extra context."));
    assert.deepEqual(resumedUpdate.value, changed, "both readers see the same committed rows and cursor");
    await stream.return();

    const next = resumed.next();
    const answer = await entry("pi.assistant", "assistant", "The final answer.");
    journal.stage({ run: { state: "ended", summary: "The final answer." }, effect: Number(answer.id) });
    await commitWrites(journal, [{ type: "entry", value: answer }], BACKGROUND_CONTEXT);
    const final = (await next).value;
    assert.equal(final.event, "rows");
    assert.ok(final.data.rows.some((row) => row.text === "The final answer."));
    assert.equal(final.data.final, true);
    assert.deepEqual((await resumed.next()).value, { event: "end", id: undefined, data: { reason: "terminal" } });
    assert.equal((await resumed.next()).done, true);
    assert.deepEqual(wakeJournals, [], "the readers never open a wake journal");

    resumed = frames(server, runId, signal, { after: initial.id, limit: 1 });
    const replay = [];
    for await (const frame of resumed) replay.push(frame);
    const pages = replay.slice(0, -1);
    assert.ok(pages.length > 1, "the replay takes multiple pages");
    assert.ok(pages.every((frame, i) => frame.event === "rows" && frame.data.has_more === (i < pages.length - 1)));
    assert.deepEqual(replay.at(-1), { event: "end", id: undefined, data: { reason: "terminal" } });
    const expected = await server.api("GET", `/runs/${runId}/timeline?after=${initial.id}`);
    assert.equal(expected.status, 200);
    assert.deepEqual(pages.flatMap((frame) => frame.data.rows), expected.body.rows, "the reconnect drains the same rows as JSON");
    assert.ok(expected.body.rows.every((row) => row.text !== "First question."), "the first page's rows do not repeat");
  } finally {
    abort.abort();
    await stream?.return().catch(() => {});
    await resumed?.return().catch(() => {});
  }
});

test("timeline SSE closes when a claim fails before any messages arrive", { timeout: 40_000 }, async (t) => {
  await useTimelineStore(t);
  const server = await serve(t, { runner: false, listerIdleMs: Infinity });
  assert.equal((await server.api("POST", "/agents", agent("sse-fail"))).status, 201);
  const started = await server.api("POST", "/agents/sse-fail/runs", { input: { content: "Start." } });
  assert.equal(started.status, 202);
  const runId = started.body.run_id;
  const claim = await server.store.claim(runId, "writer", { leaseMs: 60_000 });
  assert.ok(claim);
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]);
  const stream = frames(server, runId, signal);
  try {
    assert.equal((await stream.next()).value.data.final, false);
    const journal = server.store.journal(claim);
    const failure = { state: "failed", summary: "The harness could not open." };
    const end = { id: await journal.mintId(), conversationId: 1, kind: "agentrun.end", data: failure };
    journal.stage({ run: failure, effect: Number(end.id) });
    await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: end }], BACKGROUND_CONTEXT);
    const final = (await stream.next()).value;
    assert.equal(final.event, "rows");
    assert.equal(final.data.status, "failed");
    assert.equal(final.data.final, true);
    assert.deepEqual((await stream.next()).value, { event: "end", id: undefined, data: { reason: "terminal" } });
    assert.equal((await stream.next()).done, true);
  } finally {
    abort.abort();
    await stream.return().catch(() => {});
  }
});

test("commands wake only their run and polling sees held changes, clears, and aborts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const where = "timeline-wake-test";
  let activity = [1, "running", 1, "writer", null];
  let reads = 0;
  const store = { where, runs: { timelineActivity: async () => { reads++; return activity; } } };
  const wake = timelineWake(store, "run", controller.signal);
  const first = await wake.mark();
  wakeCommands(where, { runId: "run", what: "written" });
  await Promise.resolve();
  const hinted = await wake.wait(first);
  assert.equal(reads, 2, "the hint between rendering and waiting was remembered without a timer tick");

  const waiting = wake.wait(hinted);
  wakeCommands(where, { runId: "other", what: "answered" });
  await Promise.resolve();
  assert.equal(reads, 2, "a command for another run does not start a read");
  activity = [1, "running", 1, "writer", '{"partial":{"text":"hello"}}'];
  t.mock.timers.tick(250);
  const held = await waiting;
  assert.equal(held.activity.at(-1), activity.at(-1));

  const clearing = wake.wait(held);
  activity = [1, "running", 1, "writer", null];
  t.mock.timers.tick(250);
  const clear = await clearing;
  assert.equal(clear.activity.at(-1), null);

  activity = [2, "stopped", 1, null, null];
  const stopped = await wake.mark();
  let finished = false;
  const done = wake.wait(stopped).then((value) => { finished = true; return value; });
  t.mock.timers.tick(250);
  await Promise.resolve();
  assert.equal(reads, 6, "one idle sample for a stored stop");
  assert.equal(finished, false, "a stopped run can reopen, so the wake must keep waiting");
  controller.abort();
  assert.equal(await done, stopped);
  wakeCommands(where, { runId: "run", what: "answered" });
  t.mock.timers.tick(1_000);
  assert.equal(reads, 6, "a closed stream makes no further reads");
});
