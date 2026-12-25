// A provider that breaks pi's answer off mid-stream, under the run's one cap, on a real store: the run goes on with a
// retry and ends; each broken try stays booked at its hold with its cost unknown, and the run's usage line says that
// figure (`held_usd`) beside the known part. A message to the ended run then opens it again on a new claim: it goes on in
// the same conversation, and the usage line still holds each broken try once.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { capRun, quiet, sleep, SONNET } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";

const { runUsageOverStore } = await import("../dist/run-usage.js");
const { knownLinesOverStore } = await import("../dist/store-view.js");
after(closeOpenSessions);

const PRICE = 0.25;
const near = (a, b, said) => assert.ok(typeof a === "number" && Math.abs(a - b) < 1e-9, `${said}: ${a} is not ${b}`);
/** A 200 whose stream starts an answer and is dropped. */
const cutMidAnswer = () => {
  const start = { type: "message_start", message: { id: "msg_cut", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } };
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`));
      controller.error(new TypeError("terminated"));
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
};

/** A capped pi run whose provider breaks its first `breaks` answers off: its usage once it rests, the holds the cap
 *  admitted its requests at, and every body the provider got. */
async function brokenRun(t, breaks, capUsd) {
  const script = [{ say: "The first answer." }, { say: "The second answer." }];
  const bodies = [];
  const specOf = (sent) => {
    const origin = scriptedOrigin(script, sent);
    return piAdapterSpec({ script, tools: {}, hooks: quiet }, { price: () => PRICE, fetch: (url, init) => (bodies.push(String(init?.body ?? "")), bodies.length <= breaks ? cutMidAnswer() : origin(url, init)) });
  };
  const ran = await capRun(t, { script, specOf, runCap: { capUsd: () => capUsd, modelOf: () => SONNET } });
  assert.equal(ran.row.state, "ended", JSON.stringify({ state: ran.row.state, summary: ran.row.summary }));
  return { ...ran, bodies };
}
const lineOf = async (server) => {
  const { lines, total } = await runUsageOverStore(server, "run-1");
  const [line, ...rest] = lines.filter((one) => one.meter === "tokens");
  assert.deepEqual(rest, [], JSON.stringify(lines));
  return { line, total };
};

test("pi: two answers broken off, then one: the line holds what the cap admitted each at, and no cost changes", async (t) => {
  const { server, asked, bodies } = await brokenRun(t, 2, 10);
  assert.equal(bodies.length, 3, "two broken tries, then the answer");
  const holds = asked.map((one) => one.answer.holdUsd);
  const { line, total } = await lineOf(server);
  assert.deepEqual([line.usd, line.so_far_usd, line.unpriced, line.requests], [null, PRICE, 2, 3], JSON.stringify(line));
  near(line.held_usd, holds[0] + holds[1], "the two broken tries' holds");
  assert.deepEqual(total, { usd: null, so_far_usd: PRICE, unpriced: 2 });
  assert.equal(await knownLinesOverStore(server, "run-1"), undefined, "no billable figure, as before");
});

test("pi: with no cap the broken try was held at none: null, never $0", async (t) => {
  const { server } = await brokenRun(t, 1, undefined);
  const { line } = await lineOf(server);
  assert.deepEqual([line.usd, line.so_far_usd, line.unpriced, line.held_usd], [null, PRICE, 1, null], JSON.stringify(line));
});

test("pi: a message after it goes on in the same conversation, once, and each broken try is still held once", async (t) => {
  const { server, bodies } = await brokenRun(t, 1, 10);
  const before = (await lineOf(server)).line;
  const row = await server.runs.get("run-1");
  await server.runs.reopen("run-1", { kind: "steer", body: { text: "A question about it." } });
  const from = Date.now();
  while ((await server.runs.get("run-1")).epoch === row.epoch || (await server.runs.get("run-1")).runner !== null) {
    assert.ok(Date.now() - from < 15_000, "the message's turn ended");
    await sleep(20);
  }
  assert.equal((await server.runs.get("run-1")).state, "ended");
  assert.equal(bodies.length, 3, "the broken try and its retry, then the message's one request: nothing sent again");
  assert.ok(bodies[2].includes("The first answer.") && bodies[2].includes("A question about it."), "it sees the conversation");
  assert.equal(bodies[2].split("A question about it.").length, 2, "and the message once");
  const { line } = await lineOf(server);
  near(line.held_usd, before.held_usd, "the broken try's hold, once");
  assert.deepEqual([line.usd, line.so_far_usd, line.unpriced, line.requests], [null, 2 * PRICE, 1, 3], JSON.stringify(line));
});
