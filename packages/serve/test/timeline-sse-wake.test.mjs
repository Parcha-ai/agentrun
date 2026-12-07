import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { openStore } from "../dist/store/index.js";
import { agent, serve, withEnv } from "./support.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL } from "./store-target.mjs";

async function* frames(server, runId, signal, after) {
  const response = await fetch(`${server.url}/v2/runs/${runId}/timeline`, {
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

test("timeline SSE opens without replaying the journal and sends the final rows before one end", { timeout: 30_000 }, async (t) => {
  if (PG_URL) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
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
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(8_000)]);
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
    assert.ok(initial.data.rows.some((row) => row.text === "First question."));
    assert.deepEqual(wakeJournals, [], "the SSE wake never opens a claim journal to replay history");

    const next = stream.next();
    const answer = await entry("pi.assistant", "assistant", "The final answer.");
    journal.stage({ run: { state: "ended", summary: "The final answer." }, effect: Number(answer.id) });
    await commitWrites(journal, [{ type: "entry", value: answer }], BACKGROUND_CONTEXT);
    const final = (await next).value;
    assert.equal(final.event, "rows");
    assert.ok(final.data.rows.some((row) => row.text === "The final answer."));
    assert.equal(final.data.final, true);
    assert.deepEqual((await stream.next()).value, { event: "end", id: undefined, data: { reason: "terminal" } });
    assert.equal((await stream.next()).done, true);

    resumed = frames(server, runId, signal, initial.id);
    const replay = (await resumed.next()).value;
    assert.equal(replay.event, "rows");
    assert.ok(replay.data.rows.some((row) => row.text === "The final answer."));
    assert.ok(replay.data.rows.every((row) => row.text !== "First question."));
    assert.equal((await resumed.next()).value.event, "end");
    assert.equal((await resumed.next()).done, true);
  } finally {
    abort.abort();
    await stream?.return().catch(() => {});
    await resumed?.return().catch(() => {});
  }
});
