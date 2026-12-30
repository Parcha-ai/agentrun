import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { fauxAdapter } from "@parcha/agentrun-kernel/testing";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { sendCommand } from "../dist/runner/commands.js";
import { startRunner } from "../dist/runner/runner.js";
import { WRAP_UP_TEXT } from "../dist/wrap-up.js";
import { cap, quiet, rootEntries, STEADY } from "./adapter-pi-cap-support.mjs";
import { queue, stores, until } from "./runner-support.mjs";

// A $0.80 request at its bound. The $0.23 bill carries 9,000 input and 500 output tokens
// forward, so a cold request with the same 1,000-token answer needs $0.495 at least.
const price = { input: 10, output: 400, cacheRead: 0, cacheWrite: 10 };
const step = {
  inputTokensMax: 40_000, outputTokensAsked: 1_000, usd: 0.23,
  tokens: { input: 1_000, cacheRead: 6_000, cacheWrite: 2_000, output: 500 },
};
const command = { ...step, call: "command" };
const start = { say: "Starting.", inputTokensMax: 100, outputTokensAsked: 10, tokens: { input: 100, output: 10 }, usd: 0.005 };
const finish = (input = 9_500) => ({
  say: "Final answer.", inputTokensMax: input, outputTokensAsked: 1_000,
  tokens: { input, output: 100 }, usd: input / 1e5 + 0.04,
});

async function run(t, { capUsd, actions = [start, command, finish()], rates = price, book, late, cached, move, raise, turnBudget, adapterRead }) {
  const { server, runners, clock } = await stores({ runners: 2 });
  const gates = [], calls = [], held = [], notes = [], said = [], spend = [];
  let earlier, offered;
  const adapter = fauxAdapter({ script: () => actions });
  const tools = ["read", "command"].map((name) => ({
    name, description: name, replay: "safe", inputSchema: { type: "object" },
    call: async ({ bytes = 0, picture, structured }) => {
      calls.push(name);
      const text = "x".repeat(bytes);
      if (structured !== undefined) return { text, structured };
      return picture ? { text, images: [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }] } : { text };
    },
  }));
  const loop = createAdapterLoop(() => ({
    adapter: { ...adapter, open: (session, io) => adapter.open({
      ...session,
      // An adapter's own read goes through the gate but bypasses the host's tool wrapper.
      tools: session.tools.map((tool) => adapterRead && tool.name === "read" ? tools[0] : tool),
    }, {
      ...io,
      gate: async (call) => {
        const verdict = await io.gate(call);
        gates.push(verdict);
        return verdict;
      },
      onEvent: (event) => {
        if (event.type === "text") said.push(event.delta);
        io.onEvent(adapterRead && event.type === "tool_end" && event.name === "read" ? { ...event, ...adapterRead } : event);
      },
      models: { ...io.models,
        note: (...args) => (offered = io.models.note(...args)),
        beforeRequest: async (request) => {
          if (late && request.inputTokensMax >= 40_000) {
            earlier = await io.models.beforeRequest({ model: "faux", inputTokensMax: 100, outputTokensAsked: 10 });
          }
          const warm = cached && request.inputTokensMax >= 40_000;
          const ticket = await io.models.beforeRequest({ ...request, ...(warm ? { inputTokensCached: cached } : {}) });
          notes.push(request.noted && !ticket.noteDropped ? offered : undefined);
          return ticket;
        },
        afterRequest: async (usage, ticket, ended) => {
          if (book && usage.usd === step.usd) await book(io.models, usage, ticket, ended);
          else await io.models.afterRequest(usage, ticket, ended);
          if (earlier) {
            await io.models.afterRequest({ ...start.tokens, usd: start.usd }, earlier, { end: "answered", usd: start.usd });
            earlier = undefined;
          }
          spend.push(sessionSpendOf(await io.writer.read()).spentUsd);
        },
      },
    }) },
    session: { key: "root", label: "root", system: [], tools, context: "fresh" },
    input: "Read and answer.", record: "loop", hooks: quiet, gate: () => "allow",
    cap: { capUsd, park: (error) => cap.parkOf(error, capUsd), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
    runCap: {
      capUsd: () => capUsd, ...(cached ? { capPricing: "expected" } : {}),
      turnBudget,
      modelOf: (id) => ({ id, api: "openai-responses", price: id === "unpriced" ? null : rates, outputCeiling: 4_096 }),
      judged: (_, answer) => { if (answer?.holdUsd !== undefined) held.push(answer.holdUsd); },
    },
  }));
  await queue(server, "run-1");
  const claim = (i) => startRunner({ store: runners[i], name: "runner-" + i, createLoop: loop, ...STEADY });
  let runner = claim(0);
  t.after(() => runner.close());
  const settled = (epoch = 0) => until(async () => {
    const row = await server.runs.get("run-1");
    return row.epoch > epoch && row.runner === null && !["running", "queued"].includes(row.state) && row;
  }, "run settled", 20_000);
  let previous = 0;
  if (raise) {
    const parked = await settled();
    assert.equal(parked.state, "parked", parked.summary);
    previous = parked.epoch;
    await runner.close();
    const [{ pending }] = await rootEntries(server, "agentrun.budget");
    assert.ok(pending.spent_usd <= capUsd);
    capUsd = raise;
    await sendCommand(server, "run-1", { kind: "raise", body: { capUsd } });
    runner = claim(1);
  } else if (move) {
    await until(() => gates.length, "gate on first runner", 10_000);
    previous = (await server.runs.get("run-1")).epoch;
    runner.kill();
    clock.skewMs += STEADY.leaseMs * 2;
    runner = claim(1);
  }
  const end = await settled(previous);
  assert.equal(end.state, "ended", end.summary);
  assert.equal(said.at(-1), "Final answer.");
  assert.ok(spend.length && spend.every((usd) => usd !== null && usd <= capUsd), JSON.stringify(spend));
  return { gates, calls, notes, held };
}

test("a whole bill frees the next command without reducing the admission hold", async (t) => {
  const { calls, held } = await run(t, { capUsd: 1 });
  assert.ok(held[1] >= 0.80);
  assert.deepEqual(calls, ["command"]);
});

test("too little left names two cold answers and a typical step", async (t) => {
  const { gates, calls } = await run(t, { capUsd: 0.90 });
  assert.deepEqual(calls, []);
  assert.equal(gates[0].deny, WRAP_UP_TEXT + " This run's cap of $0.90 is below what faux needs for one more step and an answer, about $1.22.");
});

test("the billed output crosses the tier for the next request", async (t) => {
  const rates = { ...price, tiers: [{ ...price, inputTokensAbove: 9_300, output: 1_000 }] };
  const { gates } = await run(t, { capUsd: 1.47, rates });
  // Two at $1.095 and a typical step at $0.23.
  assert.match(gates[0].deny, /about \$2\.42\.$/);
});

for (const [name, change, capUsd] of [
  ["cut", { end: "lost", label: "cut" }, 1.60],
  ["stopped", { end: "stopped", streamedTokens: 10 }, 1.60],
  ["estimated", { estimated: true }, 1],
  ["provider error", { label: "error" }, 1],
]) {
  test(name + " leaves the admitted reserve in place", async (t) => {
    const book = (port, usage, ticket, ended) => port.afterRequest(
      change.estimated ? { ...usage, estimated: true } : usage, ticket, { ...ended, ...change });
    const { gates } = await run(t, { capUsd, book });
    assert.match(gates[0].deny, /^Budget nearly spent/);
  });
}

for (const other of [{ side: true }, { host: "summary" }]) {
  test("a later bill from " + (other.side ? "a side request" : "the host") + " cannot replace the last request", async (t) => {
    const book = async (port, usage, ticket, ended) => {
      const next = await port.beforeRequest({ model: "faux", inputTokensMax: 100, outputTokensAsked: 10, ...other });
      await port.afterRequest({ ...usage, estimated: true }, ticket, ended);
      await port.afterRequest({ input: 100, output: 10, usd: 0.005 }, next, { end: "answered", usd: 0.005 });
    };
    const { gates } = await run(t, { capUsd: 1, book });
    assert.match(gates[0].deny, /^Budget nearly spent/);
  });
}

test("after a large read and a raise to $1 the first command runs", async (t) => {
  const { say, ...read } = start;
  const actions = [{ ...read, call: "read", args: { bytes: 39_000 } }, command, finish()];
  const { calls } = await run(t, { capUsd: 0.50, raise: 1, actions });
  assert.deepEqual(calls, ["read", "command"]);
});

test("a new result consumes the room just freed and the run is told to finish in time", async (t) => {
  const calls = [{ call: "read", args: { bytes: 10_000 } }, { call: "command" }];
  const got = await run(t, { capUsd: 1, actions: [start, { ...step, calls }, finish(19_500)] });
  assert.deepEqual(got.calls, ["read"]);
  assert.match(got.gates[1].deny, /about \$1\.42\.$/);
  assert.match(got.notes[1], /finish now with your answer/);
});

test("a move after the bill leaves room for the first cold answer", async (t) => {
  const { gates, held } = await run(t, { capUsd: 1, cached: 20_000, move: true, actions: [start, { ...command, dies: true }, finish()] });
  assert.equal(gates[0], "allow");
  assert.equal(held.at(-1), 0.495);
});

test("an earlier turn booked last cannot lower a newer request's reserve", async (t) => {
  const book = (port, usage, ticket, ended) => port.afterRequest({ ...usage, estimated: true }, ticket, ended);
  const { gates } = await run(t, { capUsd: 1, late: true, book });
  assert.match(gates[0].deny, /^Budget nearly spent/);
});

test("the smaller reserve still covers the billed prefix with no cache", async (t) => {
  const { gates } = await run(t, { capUsd: 0.92, cached: 20_000 });
  assert.match(gates[0].deny, /about \$1\.22\.$/);
});

test("the next prompt still triggers the finish note after a smaller bill and a large result", async (t) => {
  const read = { ...step, call: "read", args: { bytes: 25_000 } };
  const { notes, calls } = await run(t, { capUsd: 1.61, actions: [start, read, finish(34_500)] });
  assert.deepEqual(calls, ["read"]);
  assert.equal(notes[1], undefined);
  assert.match(notes[2], /finish now with your answer/);
});

test("an answer that carries the prompt past its bound cannot increase the reserve", async (t) => {
  // $0.926 left covers the admitted $0.495 plus $0.43, but not $0.50 plus $0.43.
  const full = { ...command, inputTokensMax: 9_500, tokens: { ...step.tokens, output: 1_000 }, usd: 0.43 };
  const { calls } = await run(t, { capUsd: 1.361, actions: [start, full, finish(10_000)] });
  assert.deepEqual(calls, ["command"]);
});

const readResult = (picture) => ({ call: "read", args: { bytes: 100, picture } });

test("a picture after a small bill restores the admitted figure for the gate and its words", async (t) => {
  const calls = [readResult(true), { call: "command" }];
  const got = await run(t, { capUsd: 1, actions: [start, { ...step, calls }, finish()] });
  assert.deepEqual(got.calls, ["read"]);
  // Two at $0.80 plus the note's bytes, and the typical $0.23, rounded up to cents.
  assert.equal(got.gates[1].deny, WRAP_UP_TEXT + " This run's cap of $1 is below what faux needs for one more step and an answer, about $1.84.");
});

test("the same result text without a picture leaves room for the next command", async (t) => {
  const calls = [readResult(false), { call: "command" }];
  const got = await run(t, { capUsd: 1, actions: [start, { ...step, calls }, finish()] });
  assert.deepEqual(got.calls, ["read", "command"]);
});

test("the next priced request after a picture can lower its own reserve", async (t) => {
  const actions = [start, { ...step, ...readResult(true) }, command, finish()];
  const got = await run(t, { capUsd: 1.235, actions });
  assert.deepEqual(got.calls, ["read", "command"]);
});

test("an unpriced main request admitted under a turn budget keeps the last priced reserve", async (t) => {
  const turnBudget = async () => ({ guardUsd: 2, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 });
  const book = async (port, usage, ticket, ended) => {
    await port.afterRequest(usage, ticket, ended);
    const next = await port.beforeRequest({ model: "unpriced", inputTokensMax: 100, outputTokensAsked: 10 });
    await port.afterRequest({ input: 100, output: 10, usd: 0.23 }, next, { end: "answered", usd: 0.23 });
  };
  const got = await run(t, { capUsd: 1, book, turnBudget });
  assert.deepEqual(got.calls, []);
  assert.equal(got.gates[0].deny, WRAP_UP_TEXT + " This run's cap of $1 is below what faux needs for one more step and an answer, about $1.22.");
});

test("a structured value beside the result text leaves room for the next command", async (t) => {
  const calls = [{ call: "read", args: { bytes: 100, structured: { title: "Page" } } }, { call: "command" }];
  const got = await run(t, { capUsd: 1, actions: [start, { ...step, calls }, finish()] });
  assert.deepEqual(got.calls, ["read", "command"]);
});

const adapterActions = [start, { ...step, calls: [{ call: "read", args: { bytes: 10_000 } }, { call: "command" }] }, finish(19_500)];

test("a tool_end alone without result keeps the admitted reserve", async (t) => {
  const got = await run(t, { capUsd: 1, actions: adapterActions, adapterRead: {} });
  assert.deepEqual(got.calls, ["read"]);
  assert.match(got.gates[1].deny, /about \$1\.84\.$/);
});

test("a tool_end alone with text counts its bytes and allows a command when they fit", async (t) => {
  const options = { actions: adapterActions, adapterRead: { result: "x".repeat(10_000) } };
  const tight = await run(t, { ...options, capUsd: 1 });
  assert.deepEqual(tight.calls, ["read"]);
  assert.match(tight.gates[1].deny, /about \$1\.42\.$/);
  const room = await run(t, { ...options, capUsd: 1.1 });
  assert.deepEqual(room.calls, ["read", "command"]);
});
